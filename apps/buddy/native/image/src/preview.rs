use super::validation::{checked_decoder, decode_error};
use super::{ImageError, encode_bounded};
use image::codecs::{jpeg::JpegEncoder, webp::WebPEncoder};
use image::{
    DynamicImage, ExtendedColorType, GenericImageView, ImageDecoder, RgbImage, RgbaImage, imageops,
};
use serde::Deserialize;

const MAX_PREVIEW_PIXELS: u32 = 1_048_576;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PreviewOptions {
    mime_type: String,
    variant: Variant,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Variant {
    Thumbnail,
    Preview,
}

pub(super) fn transform(bytes: &[u8], options: &PreviewOptions) -> Result<Vec<u8>, ImageError> {
    let mut decoder = checked_decoder(bytes, &options.mime_type)?;
    let orientation = decoder.orientation().map_err(decode_error)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    let max_edge = match options.variant {
        Variant::Thumbnail => 320.0,
        Variant::Preview => 1280.0,
    };
    image = resize(image, max_edge);
    // Both bounds are rotation invariant; only rotate the downscaled frame.
    image.apply_orientation(orientation);
    encode(image, &options.variant)
}

fn resize(mut image: DynamicImage, max_edge: f64) -> DynamicImage {
    let (width, height) = image.dimensions();
    let scale = (max_edge / f64::from(width.max(height)))
        .min((f64::from(MAX_PREVIEW_PIXELS) / (f64::from(width) * f64::from(height))).sqrt());
    if scale >= 1.0 {
        return image;
    }
    let scaled = |side| ((f64::from(side) * scale) as u32).max(1);
    let (w, h) = (scaled(width), scaled(height));
    // Filter premultiplied colors so invisible pixels cannot bleed into visible edges.
    if image.color().has_alpha() {
        let mut rgba = image.into_rgba8();
        scale_alpha(&mut rgba, true);
        image = DynamicImage::ImageRgba8(rgba);
    }
    // Bound the floating-point resampler's intermediate buffer for very large reductions.
    if scale < 0.25 {
        image = image.thumbnail_exact((w * 2).min(width), (h * 2).min(height));
    }
    image = image.resize_exact(w, h, imageops::FilterType::CatmullRom);
    if let Some(rgba) = image.as_mut_rgba8() {
        scale_alpha(rgba, false);
    }
    image
}

fn scale_alpha(image: &mut RgbaImage, premultiply: bool) {
    for pixel in image.pixels_mut() {
        let alpha = u16::from(pixel[3]);
        if alpha == 255 {
            continue;
        }
        if alpha == 0 {
            pixel.0 = [0; 4];
            continue;
        }
        let (mul, div) = if premultiply {
            (alpha, 255)
        } else {
            (255, alpha)
        };
        for channel in &mut pixel.0[..3] {
            *channel = ((u16::from(*channel) * mul + div / 2) / div).min(255) as u8;
        }
    }
}

fn encode(image: DynamicImage, variant: &Variant) -> Result<Vec<u8>, ImageError> {
    let (width, height) = image.dimensions();
    if image.color().has_alpha() && image.pixels().any(|(_, _, pixel)| pixel[3] != 255) {
        let rgba = image.into_rgba8();
        return encode_bounded(|out| {
            WebPEncoder::new_lossless(out).encode(&rgba, width, height, ExtendedColorType::Rgba8)
        });
    }
    let rgb = image.into_rgb8();
    if let Some((palette, indices)) = indexed_colors(&rgb) {
        return encode_bounded(|out| {
            let mut encoder = png::Encoder::new(out, width, height);
            encoder.set_color(png::ColorType::Indexed);
            encoder.set_palette(palette);
            encoder.set_filter(png::Filter::NoFilter);
            let mut writer = encoder.write_header()?;
            writer.write_image_data(&indices)?;
            writer.finish()
        });
    }
    let quality = match variant {
        Variant::Thumbnail => 78,
        Variant::Preview => 84,
    };
    encode_bounded(|out| JpegEncoder::new_with_quality(out, quality).encode_image(&rgb))
}

// Flat UI screenshots often compress better as indexed PNG than JPEG, without ringing around text.
// Reserve finer luminance steps for near-neutral backgrounds, borders and antialiased glyphs.
fn indexed_colors(image: &RgbImage) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut lookup = [u16::MAX; 4096 + 64];
    let mut colors = Vec::with_capacity(256);
    let mut indices = Vec::with_capacity(image.as_raw().len() / 3);
    for pixel in image.pixels() {
        let [r, g, b] = pixel.0.map(u32::from);
        let bucket = if r.max(g).max(b) - r.min(g).min(b) <= 16 {
            4096 + (r + 2 * g + b) / 16
        } else {
            (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4)
        };
        let index = &mut lookup[bucket as usize];
        if *index == u16::MAX {
            // More than 256 buckets: stop immediately and use JPEG instead.
            *index = u16::from(u8::try_from(colors.len()).ok()?);
            colors.push([0u32; 4]);
        }
        let [red, green, blue, count] = &mut colors[usize::from(*index)];
        *red += r;
        *green += g;
        *blue += b;
        *count += 1;
        indices.push(*index as u8);
    }
    let palette = colors
        .into_iter()
        .flat_map(|[r, g, b, count]| [r, g, b].map(|sum| ((sum + count / 2) / count) as u8))
        .collect();
    Some((palette, indices))
}

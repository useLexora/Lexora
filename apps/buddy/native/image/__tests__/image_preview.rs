use image::codecs::{gif::GifEncoder, jpeg::JpegEncoder};
use image::{
    DynamicImage, Frame, GenericImageView, ImageEncoder, ImageFormat, Rgb, RgbImage, Rgba,
    RgbaImage,
};
use lexora_buddy_image_transform::{ImageError, run};
use serde_json::json;
use std::io::Cursor;

fn request(input: &[u8], options: serde_json::Value) -> Result<Vec<u8>, ImageError> {
    let metadata =
        serde_json::to_vec(&json!({ "operation": "preview", "options": options })).unwrap();
    let mut bytes = (metadata.len() as u32).to_be_bytes().to_vec();
    bytes.extend(metadata);
    bytes.extend(input);
    let mut output = Vec::new();
    run(bytes.as_slice(), &mut output).inspect_err(|_| assert!(output.is_empty()))?;
    Ok(output)
}

fn preview(input: &[u8], mime: &str, variant: &str) -> Vec<u8> {
    request(input, json!({ "mimeType": mime, "variant": variant })).unwrap()
}

fn encode(image: &DynamicImage, format: ImageFormat) -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    image.write_to(&mut bytes, format).unwrap();
    bytes.into_inner()
}

#[test]
fn supported_inputs_produce_static_images_without_upscaling() {
    let image = DynamicImage::ImageRgb8(RgbImage::from_pixel(7, 11, Rgb([200, 30, 12])));
    for (format, mime) in [
        (ImageFormat::Png, "image/png"),
        (ImageFormat::Jpeg, "image/jpeg"),
        (ImageFormat::WebP, "image/webp"),
        (ImageFormat::Gif, "image/gif"),
        (ImageFormat::Bmp, "image/bmp"),
    ] {
        let source = encode(&image, format);
        let output = preview(&source, mime, "thumbnail");
        assert_ne!(output, source);
        assert!(matches!(
            image::guess_format(&output).unwrap(),
            ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
        ));
        let result = image::load_from_memory(&output).unwrap();
        assert_eq!(result.dimensions(), (7, 11));
        assert!(result.get_pixel(3, 5)[0] > 180);
    }
}

#[test]
fn constrains_long_edge_and_pixel_count_without_flattening_thin_images() {
    for (width, height, variant, expected) in [
        (1600, 400, "thumbnail", (320, 80)),
        (400, 1600, "preview", (320, 1280)),
        (1100, 1100, "preview", (1024, 1024)),
        (5000, 1, "thumbnail", (320, 1)),
    ] {
        let source = encode(&DynamicImage::new_rgb8(width, height), ImageFormat::Png);
        let output = preview(&source, "image/png", variant);
        assert_eq!(
            image::load_from_memory(&output).unwrap().dimensions(),
            expected
        );
    }
}

#[test]
fn preserves_ui_contrast_and_uses_jpeg_when_colors_do_not_fit_the_palette() {
    let ui = RgbImage::from_fn(80, 24, |x, _| match x {
        0..40 => Rgb([250, 250, 248]),
        40 => Rgb([225, 225, 225]),
        _ => Rgb([255, 255, 255]),
    });
    let source = encode(&DynamicImage::ImageRgb8(ui.clone()), ImageFormat::Png);
    let output = preview(&source, "image/png", "preview");
    assert_eq!(image::guess_format(&output).unwrap(), ImageFormat::Png);
    assert_eq!(image::load_from_memory(&output).unwrap().to_rgb8(), ui);

    let colorful = RgbImage::from_fn(64, 64, |x, y| {
        Rgb([(x * 4) as u8, (y * 4) as u8, ((x + y) * 37) as u8])
    });
    let source = encode(&DynamicImage::ImageRgb8(colorful), ImageFormat::Bmp);
    let output = preview(&source, "image/bmp", "preview");
    assert_eq!(image::guess_format(&output).unwrap(), ImageFormat::Jpeg);
    assert!(output.len() < source.len());
    assert_eq!(
        image::load_from_memory(&output).unwrap().dimensions(),
        (64, 64)
    );
}

#[test]
fn resizes_transparency_without_bleeding_hidden_colors_into_edges() {
    let pixels = RgbaImage::from_fn(640, 2, |x, _| {
        if x < 320 {
            Rgba([255, 0, 0, 255])
        } else {
            Rgba([0, 0, 255, 0])
        }
    });
    let source = encode(&DynamicImage::ImageRgba8(pixels), ImageFormat::Png);
    let output = preview(&source, "image/png", "thumbnail");
    let image = image::load_from_memory(&output).unwrap().into_rgba8();
    assert_eq!(image.dimensions(), (320, 1));
    assert_eq!(image.get_pixel(0, 0)[3], 255);
    assert_eq!(image.get_pixel(319, 0)[3], 0);
    let edge = image.get_pixel(159, 0);
    assert!((1..255).contains(&edge[3]));
    assert_eq!(&edge.0[..3], &[255, 0, 0]);
}

#[test]
fn flattens_gif_to_its_first_frame() {
    let mut source = Vec::new();
    let frames = [Rgba([255, 0, 0, 255]), Rgba([0, 0, 255, 255])]
        .map(|color| Frame::new(RgbaImage::from_pixel(16, 16, color)));
    GifEncoder::new(&mut source).encode_frames(frames).unwrap();
    let output = preview(&source, "image/gif", "preview");
    let image = image::load_from_memory(&output).unwrap();
    assert_eq!(image.get_pixel(8, 8), Rgba([255, 0, 0, 255]));
}

#[test]
fn applies_exif_rotation_to_pixels() {
    let pixels = RgbImage::from_fn(
        32,
        16,
        |x, _| if x < 16 { Rgb([0; 3]) } else { Rgb([255; 3]) },
    );
    let mut source = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut source, 95);
    // Little-endian TIFF with one orientation tag, 6 = rotate clockwise by 90 degrees.
    let exif = b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    encoder.set_exif_metadata(exif.to_vec()).unwrap();
    encoder.encode_image(&pixels).unwrap();
    let output = preview(&source, "image/jpeg", "preview");
    let image = image::load_from_memory(&output).unwrap();
    assert_eq!(image.dimensions(), (16, 32));
    assert!(image.get_pixel(8, 4)[0] < 8);
    assert!(image.get_pixel(8, 28)[0] > 247);
}

#[test]
fn rejects_untrusted_metadata_and_invalid_or_oversized_images_without_output() {
    let source = encode(&DynamicImage::new_rgb8(5, 3), ImageFormat::Png);
    for options in [
        json!({ "mimeType": "image/png" }),
        json!({ "mimeType": "image/png", "variant": "original" }),
        json!({ "mimeType": "image/png", "variant": "thumbnail", "width": 5000 }),
    ] {
        assert!(matches!(
            request(&source, options),
            Err(ImageError::InvalidOptions)
        ));
    }
    let options = json!({ "mimeType": "image/png", "variant": "preview" });
    assert!(matches!(
        request(&source[..source.len() / 2], options.clone()),
        Err(ImageError::InvalidImage)
    ));
    assert!(matches!(
        request(
            &source,
            json!({"mimeType":"image/jpeg", "variant":"preview"})
        ),
        Err(ImageError::InvalidImage)
    ));
    let mut header = Vec::new();
    drop(
        png::Encoder::new(&mut header, 5001, 5000)
            .write_header()
            .unwrap(),
    );
    assert!(matches!(
        request(&header, options),
        Err(ImageError::InputTooLarge)
    ));
}

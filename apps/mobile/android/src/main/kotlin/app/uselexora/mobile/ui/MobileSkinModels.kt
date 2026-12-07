package app.uselexora.mobile.ui

import org.json.JSONObject

internal data class NewTaskStyle(
    val illustration: SkinSurfaceImage,
    val widthFraction: Float,
    val cutCorners: Boolean,
    val outline: Long,
    val underlay: Long,
    val offset: Float,
) {
    companion object {
        fun parse(value: JSONObject, id: String) = NewTaskStyle(
            SkinSurfaceImage(resolveSkinAsset("skins/$id/", value.getString("illustration"), setOf("png", "webp")), null),
            value.getDouble("widthFraction").toFloat().also { require(it in .2f..1f) },
            when (value.getString("corners")) {
                "rounded" -> false
                "cut" -> true
                else -> error("Unknown composer corners")
            },
            value.getString("outline").skinColor(),
            value.getString("underlay").skinColor(),
            value.getDouble("offset").toFloat().also { require(it in 0f..4f) },
        )
    }
}

internal data class ReturnToLatestStyle(
    val cutCorners: Boolean,
    val surface: String,
    val surfaceEnd: String?,
    val activeSurface: String,
    val border: String,
    val activeBorder: String,
    val icon: String,
    val activeIcon: String,
    val underlay: String,
    val offset: Float,
    val softShadow: Boolean,
    val accentBar: String?,
) {
    fun cssVariables(): Map<String, String> = buildMap {
        put("--reader-latest-shape", if (cutCorners) "cut" else "rounded")
        put("--reader-latest-bg", if (surfaceEnd != null) "linear-gradient(155deg, $surface 0%, $surfaceEnd 100%)" else surface)
        put("--reader-latest-active-bg", activeSurface)
        put("--reader-latest-border", border)
        put("--reader-latest-active-border", activeBorder)
        put("--reader-latest-icon", icon)
        put("--reader-latest-active-icon", activeIcon)
        put("--reader-latest-underlay", underlay)
        put("--reader-latest-offset", "${offset}px")
        if (!softShadow) put("--reader-latest-shadow", "none")
        if (accentBar != null) put("--reader-latest-accent-bar", accentBar)
    }

    companion object {
        fun parse(value: JSONObject): ReturnToLatestStyle {
            val cut = when (value.getString("corners")) {
                "rounded" -> false
                "cut" -> true
                else -> error("Unknown returnToLatest corners")
            }
            val shadow = value.optString("shadow", "soft")
            require(shadow in setOf("soft", "none")) { "Unknown returnToLatest shadow" }
            val surface = value.getString("surface").requireRgbColor()
            val surfaceEnd = value.optString("surfaceEnd").takeIf { it.isNotEmpty() }?.requireRgbColor()
            val activeSurface = value.getString("activeSurface").requireRgbColor()
            val border = value.getString("border").requireRgbColor()
            val activeBorder = value.getString("activeBorder").requireRgbColor()
            val icon = value.getString("icon").requireRgbColor()
            val activeIcon = value.getString("activeIcon").requireRgbColor()
            val underlay = value.getString("underlay").requireRgbColor()
            val offset = value.getDouble("offset").toFloat().also { require(it in 0f..3f) }
            val accentBar = value.optString("accentBar").takeIf { it.isNotEmpty() }?.requireRgbColor()
            return ReturnToLatestStyle(cut, surface, surfaceEnd, activeSurface, border, activeBorder, icon, activeIcon, underlay, offset, shadow == "soft", accentBar)
        }
    }
}

internal data class BuiltinSkinVariant(
    val palette: JSONObject,
    val home: JSONObject?,
    val connectionSignal: Long,
    val feedbackSurface: Long,
    val syncLine: Long,
    val syncLineCore: Long?,
    val newTask: NewTaskStyle?,
    val returnToLatest: ReturnToLatestStyle? = null,
) {
    fun readerAppearance(): JSONObject {
        val style = returnToLatest ?: return palette
        val variables = JSONObject(palette.getJSONObject("variables").toString())
        for ((key, value) in style.cssVariables()) variables.put(key, value)
        return JSONObject()
            .put("colors", palette.getJSONObject("colors"))
            .put("variables", variables)
    }
}

internal data class BuiltinSkin(
    val id: String,
    val version: Int,
    val name: Map<String, String>,
    private val variants: Map<String, BuiltinSkinVariant>,
) {
    fun variant(dark: Boolean): BuiltinSkinVariant = variants.getValue(if (dark) "dark" else "light")
    fun label(language: String): String = name[language] ?: name.getValue("en")

    companion object {
        fun parse(document: JSONObject): BuiltinSkin {
            require(document.get("schemaVersion") == 1) { "Unsupported skin schema" }
            val id = document.get("id") as? String
            require(id != null && validSkinId(id)) { "Invalid skin id" }
            val version = document.get("version")
            require(version is Int && version > 0) { "Invalid skin version" }
            val names = document.getJSONObject("name")
            val name = listOf("zh", "en").associateWith { language ->
                val value = names.get(language)
                require(value is String && value.isNotBlank() && value.length <= 160) { "Invalid skin name" }
                value
            }
            val variants = document.getJSONObject("variants")
            return BuiltinSkin(id, version, name, listOf("light", "dark").associateWith { mode ->
                val variant = variants.getJSONObject(mode)
                val palette = variant.getJSONObject("palette")
                validatePalette(palette)
                val home = variant.get("home")
                require(home === JSONObject.NULL || home is JSONObject) { "Skin home must be an object or null" }
                val signal = variant.optString("connectionSignal", palette.getJSONObject("colors").getString("accent").take(7))
                require(Regex("#[0-9a-fA-F]{6}").matches(signal)) { "Invalid connection signal color" }
                BuiltinSkinVariant(palette, home as? JSONObject, signal.skinColor(),
                    variant.optString("feedbackSurface", palette.getJSONObject("colors").getString("raised")).skinColor(),
                    variant.getString("syncLine").skinColor(), variant.optString("syncLineCore").takeIf { it.isNotEmpty() }?.skinColor(),
                    variant.optJSONObject("newTask")?.let { NewTaskStyle.parse(it, id) },
                    variant.optJSONObject("returnToLatest")?.let { ReturnToLatestStyle.parse(it) })
            })
        }
    }
}

internal class MobileSkinCatalog private constructor(val skins: List<BuiltinSkin>) {
    fun get(id: String?): BuiltinSkin = skins.firstOrNull { it.id == id } ?: skins.first()

    companion object {
        const val DEFAULT_ID = "color-play"

        fun load(readAsset: (String) -> String): MobileSkinCatalog {
            val index = JSONObject(readAsset("skins/index.json"))
            require(index.get("schemaVersion") == 1) { "Unsupported skin index schema" }
            val entries = index.getJSONArray("skins")
            val ids = (0 until entries.length()).map { position ->
                val id = entries.get(position)
                require(id is String && validSkinId(id)) { "Invalid skin index id" }
                id
            }
            require(ids.toSet().size == ids.size && ids.firstOrNull() == DEFAULT_ID) { "Skin index requires unique ids with $DEFAULT_ID first" }
            return MobileSkinCatalog(ids.map { id ->
                BuiltinSkin.parse(JSONObject(readAsset("skins/$id/skin.json"))).also {
                    require(it.id == id) { "Skin id does not match its index entry" }
                }
            })
        }
    }
}

private val skinIdPattern = Regex("[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
private fun validSkinId(id: String): Boolean = id.length <= 80 && skinIdPattern.matches(id)
private val rgbColorPattern = Regex("#[0-9a-fA-F]{6}")
private val colorPattern = Regex("#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?")
private fun String.requireRgbColor(): String = also { require(rgbColorPattern.matches(it)) { "Invalid skin color: $it" } }
private val nativeColors = setOf(
    "accent", "on-accent", "selected", "selected-fg", "success", "success-surface", "canvas", "fg",
    "surface", "strong", "subtle", "muted", "composer", "raised", "border-strong", "border",
    "warning", "warning-surface", "danger", "danger-surface", "reading", "reading-fg",
)

private fun validatePalette(palette: JSONObject) {
    val colors = palette.getJSONObject("colors")
    require(nativeColors.all(colors::has)) { "Incomplete skin colors" }
    for (key in colors.keys()) {
        val value = colors.get(key)
        require(value is String && colorPattern.matches(value)) { "Invalid skin color: $key" }
    }
    val variables = palette.getJSONObject("variables")
    require(listOf("--buddy-surface-canvas", "--ms-background", "--buddy-font-body", "--buddy-font-mono").all(variables::has)) { "Incomplete skin variables" }
    for (key in variables.keys()) {
        val value = variables.get(key)
        require(key.startsWith("--") && value is String && value.isNotBlank()) { "Invalid skin variable: $key" }
    }
}

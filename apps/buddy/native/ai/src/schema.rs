//! Pi constrained-sampling JSON schema conversion. A failed "prefer" request
//! falls back to the original schema, including any optional fields.
use serde_json::{Value, json};

pub(crate) fn tool_parameters(
    tool: &Value,
    supports_strict: bool,
) -> Result<(Value, bool), String> {
    let options = &tool["constrainedSampling"];
    let params = &tool["parameters"];
    if options["type"] != "json_schema" {
        return Ok((params.clone(), false));
    }
    let strict = if supports_strict {
        strict_schema(params)
    } else {
        Err("strict tools are unsupported".into())
    };
    match strict {
        Ok(schema) => Ok((schema, true)),
        Err(reason) if options["strict"] == "require" => Err(format!(
            "Tool \"{}\" requires JSON-schema constrained sampling, but {reason}.",
            tool["name"].as_str().unwrap_or_default()
        )),
        Err(_) => Ok((params.clone(), false)),
    }
}

fn strict_schema(params: &Value) -> Result<Value, String> {
    if params["type"] != "object" {
        return Err("root schema must have type object".into());
    }
    let mut strict = params.clone();
    constrain(&mut strict)?;
    Ok(strict)
}

fn includes(schema: &Value, key: &str, value: &Value) -> bool {
    schema
        .get(key)
        .and_then(Value::as_array)
        .is_some_and(|a| a.contains(value))
}

fn nullable(schema: &Value) -> bool {
    schema["type"] == "null"
        || includes(schema, "type", &Value::from("null"))
        || schema.get("const").is_some_and(Value::is_null)
        || includes(schema, "enum", &Value::Null)
        || schema["anyOf"]
            .as_array()
            .is_some_and(|items| items.iter().any(nullable))
}

fn structured(schema: &Value) -> bool {
    schema.get("items").is_some()
        || schema.get("properties").is_some()
        || ["array", "object"]
            .into_iter()
            .any(|s| schema["type"] == s || includes(schema, "type", &Value::from(s)))
}

fn constrain(schema: &mut Value) -> Result<(), String> {
    const UNSUPPORTED: &[&str] = &[
        "$ref",
        "$defs",
        "definitions",
        "allOf",
        "oneOf",
        "patternProperties",
        "dependentSchemas",
        "dependencies",
        "unevaluatedProperties",
        "propertyNames",
        "contains",
        "prefixItems",
        "not",
        "if",
        "then",
        "else",
    ];
    let obj = schema
        .as_object_mut()
        .ok_or("boolean schemas are unsupported")?;
    if let Some(keyword) = UNSUPPORTED.iter().find(|&&key| obj.contains_key(key)) {
        return Err(format!("{keyword} schemas are unsupported"));
    }
    if !["type", "anyOf", "enum"]
        .into_iter()
        .any(|key| obj.contains_key(key))
    {
        return Err("schemas without a type are unsupported".into());
    }
    if let Some(variants) = obj.get_mut("anyOf") {
        let variants = variants
            .as_array_mut()
            .filter(|a| !a.is_empty())
            .ok_or("anyOf must contain at least one schema")?;
        for variant in variants {
            if structured(variant) {
                return Err("object and array unions are unsupported".into());
            }
            constrain(variant)?;
        }
    }
    if let Some(items) = obj.get_mut("items") {
        if items.is_array() {
            return Err("tuple schemas are unsupported".into());
        }
        constrain(items)?;
    }
    if !obj.get("type").is_some_and(|t| t == "object") {
        return if obj.contains_key("properties") {
            Err("properties require type object".into())
        } else {
            Ok(())
        };
    }
    if obj.get("additionalProperties").is_some_and(|v| v != false) {
        return Err("schema-valued or true additionalProperties is unsupported".into());
    }
    let required = match obj.shift_remove("required") {
        Some(Value::Array(keys)) if keys.iter().all(Value::is_string) => keys,
        Some(_) => return Err("object required must be a string array".into()),
        None => Vec::new(),
    };
    let mut names = Vec::new();
    if let Some(properties) = obj.get_mut("properties") {
        let fields = properties
            .as_object_mut()
            .ok_or("object properties must be a schema map")?;
        for (key, field) in fields {
            constrain(field)?;
            if !required.iter().any(|k| k == key) && !nullable(field) {
                *field = json!({ "anyOf": [field.take(), { "type": "null" }] });
            }
            names.push(Value::from(key.clone()));
        }
    }
    if required.iter().any(|key| !names.contains(key)) {
        return Err("required contains an unknown property".into());
    }
    obj.insert("required".into(), Value::Array(names));
    obj.insert("additionalProperties".into(), Value::Bool(false));
    Ok(())
}

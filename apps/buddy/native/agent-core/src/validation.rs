//! Tool argument compatibility at the model boundary. Validate an owned copy
//! so coercion and host edits never rewrite the original tool call.

use crate::Tool;
use jsonschema::Validator;
use serde_json::Value;

fn local_ref<'a>(root: &'a Value, schema: &Value) -> Option<&'a Value> {
    root.pointer(schema["$ref"].as_str()?.strip_prefix('#')?)
}

// Some MCP servers publish incomplete definitions. Reject the value at the
// broken pointer, while unrelated properties of the tool stay usable. Walk
// schema positions only: defaults, examples and enum values are application data.
fn reject_dangling(node: &mut Value, root: &Value) {
    if node["$ref"]
        .as_str()
        .is_some_and(|s| s.starts_with("#/") && !s.contains('%'))
        && local_ref(root, node).is_none()
    {
        *node = Value::Bool(false);
        return;
    }
    let Some(map) = node.as_object_mut() else {
        return;
    };
    for (key, value) in map {
        match key.as_str() {
            "$defs" | "definitions" | "properties" | "patternProperties" | "dependentSchemas" => {
                if let Some(children) = value.as_object_mut() {
                    for child in children.values_mut() {
                        reject_dangling(child, root);
                    }
                }
            }
            "allOf" | "anyOf" | "oneOf" | "prefixItems" | "items" if value.is_array() => {
                for child in value.as_array_mut().unwrap() {
                    reject_dangling(child, root);
                }
            }
            "items"
            | "additionalItems"
            | "additionalProperties"
            | "contains"
            | "not"
            | "if"
            | "then"
            | "else"
            | "propertyNames"
            | "unevaluatedItems"
            | "unevaluatedProperties" => reject_dangling(value, root),
            _ => {}
        }
    }
}

fn compile(schema: &Value) -> Result<Validator, String> {
    let build = |s: &Value| {
        jsonschema::options()
            .should_validate_formats(true)
            .build(s)
            .map_err(|err| err.to_string())
    };
    build(schema).or_else(|err| {
        let mut repaired = schema.clone();
        reject_dangling(&mut repaired, schema);
        if repaired == *schema {
            Err(err)
        } else {
            build(&repaired)
        }
    })
}

fn accepts(schema: &Value, value: &Value, root: &Value) -> bool {
    if let Ok(check) = jsonschema::options()
        .should_validate_formats(true)
        .build(schema)
    {
        return check.is_valid(value);
    }
    // A union branch can reference a definition outside the branch.
    let mut scoped = schema.clone();
    if let Some(object) = scoped.as_object_mut() {
        for key in ["$defs", "definitions"] {
            if let Some(definitions) = root.get(key) {
                object.entry(key).or_insert_with(|| definitions.clone());
            }
        }
    }
    compile(&scoped).is_ok_and(|v| v.is_valid(value))
}

fn number(text: &str) -> Option<f64> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0.0);
    }
    for (prefix, base) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return u64::from_str_radix(digits, base).ok().map(|n| n as f64);
        }
    }
    text.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn numeric(value: &Value, loose: bool) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(f64::from(u8::from(*b))),
        Value::String(s) if loose && s.eq_ignore_ascii_case("true") => Some(1.0),
        Value::String(s) if loose && s.eq_ignore_ascii_case("false") => Some(0.0),
        Value::String(s) if loose && s.ends_with('n') => {
            let integer = s.strip_suffix('n')?.parse::<i64>().ok()?;
            (integer.unsigned_abs() < (1 << 53) && format!("{integer}n") == *s)
                .then_some(integer as f64)
        }
        Value::String(s) if loose || !s.trim().is_empty() => number(s),
        _ => None,
    }
}

// Single-type schemas use pi-schema's TypeBox-style conversions. A type
// array, e.g. ["integer","null"], only permits primitive conversions.
fn scalar(value: &Value, kind: &str, loose: bool) -> Option<Value> {
    match kind {
        "integer" | "number" => {
            if value.is_i64() || value.is_u64() {
                return Some(value.clone());
            }
            let mut n = numeric(value, loose)?;
            if kind == "integer" {
                if !loose && n.fract() != 0.0 {
                    return None;
                }
                n = n.trunc();
            }
            if n.fract() == 0.0 && n.abs() <= (1_u64 << 53) as f64 {
                return Some((n as i64).into());
            }
            Some(n.into())
        }
        "boolean" => match value {
            Value::Bool(_) => Some(value.clone()),
            Value::Null => Some(false.into()),
            Value::Number(n) if n.as_f64() == Some(1.0) => Some(true.into()),
            Value::Number(n) if n.as_f64() == Some(0.0) => Some(false.into()),
            Value::String(s)
                if s == "true" || (loose && (s == "1" || s.eq_ignore_ascii_case("true"))) =>
            {
                Some(true.into())
            }
            Value::String(s)
                if s == "false" || (loose && (s == "0" || s.eq_ignore_ascii_case("false"))) =>
            {
                Some(false.into())
            }
            _ => None,
        },
        "string" => match value {
            Value::String(_) => Some(value.clone()),
            Value::Null if !loose => Some("".into()),
            Value::Number(n) if n.is_f64() => Some(n.as_f64()?.to_string().into()),
            Value::Null | Value::Bool(_) | Value::Number(_) => Some(value.to_string().into()),
            _ => None,
        },
        "null"
            if value.is_null()
                || value == false
                || value.as_f64() == Some(0.0)
                || value == ""
                || (loose
                    && value.as_str().is_some_and(|s| {
                        s == "0"
                            || s.eq_ignore_ascii_case("null")
                            || s.eq_ignore_ascii_case("undefined")
                    })) =>
        {
            Some(Value::Null)
        }
        _ => None,
    }
}

fn matches_kind(v: &Value, kind: &str) -> bool {
    match kind {
        "integer" => v.as_f64().is_some_and(|n| n.fract() == 0.0),
        "number" => v.is_number(),
        "string" => v.is_string(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        "boolean" => v.is_boolean(),
        "null" => v.is_null(),
        _ => false,
    }
}

fn coerce(value: &mut Value, schema: &Value, root: &Value, depth: usize, budget: &mut usize) {
    // Bound speculative conversions through recursive unions and array wrapping.
    if depth >= 48 || *budget == 0 || !schema.is_object() {
        return;
    }
    *budget -= 1;
    let next = depth + 1;
    if let Some(target) = local_ref(root, schema) {
        coerce(value, target, root, next, budget);
        return;
    }
    // A sibling can require conversion while this value is already a valid
    // enum member. Do not convert "1" to 1 when both are explicitly allowed.
    if schema["enum"]
        .as_array()
        .is_some_and(|values| values.contains(value))
    {
        return;
    }
    let literals = schema
        .get("const")
        .into_iter()
        .chain(schema["enum"].as_array().into_iter().flatten());
    for literal in literals {
        let kind = match literal {
            Value::Number(_) => "number",
            Value::String(_) => "string",
            Value::Bool(_) => "boolean",
            _ => continue,
        };
        if scalar(value, kind, true).as_ref() == Some(literal) {
            *value = literal.clone();
            return;
        }
    }
    for branch in schema["allOf"].as_array().into_iter().flatten() {
        coerce(value, branch, root, next, budget);
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(branches) = schema[key].as_array()
            && !branches.iter().any(|branch| accepts(branch, value, root))
        {
            for branch in branches {
                if *budget == 0 {
                    break;
                }
                let mut candidate = value.clone();
                coerce(&mut candidate, branch, root, next, budget);
                if accepts(schema, &candidate, root) {
                    *value = candidate;
                    break;
                }
            }
        }
    }

    let kind = schema["type"].as_str();
    if let Some(kinds) = schema["type"].as_array() {
        let mut kinds = kinds.iter().filter_map(Value::as_str);
        if !kinds.clone().any(|s| matches_kind(value, s))
            && let Some(converted) = kinds.find_map(|s| scalar(value, s, false))
        {
            *value = converted;
        }
    } else if let Some(kind) = kind
        && let Some(converted) = scalar(value, kind, true)
    {
        *value = converted;
    }

    if let Some(map) = value.as_object_mut() {
        for (key, sub) in schema["properties"].as_object().into_iter().flatten() {
            let required = schema["required"]
                .as_array()
                .is_some_and(|a| a.iter().any(|n| n == key));
            if !required
                && map.get(key).is_some_and(Value::is_null)
                && sub.get("$ref").is_none()
                && !accepts(sub, &Value::Null, root)
            {
                map.shift_remove(key);
            } else if let Some(item) = map.get_mut(key) {
                coerce(item, sub, root, next, budget);
            }
        }
        if schema["additionalProperties"].is_object() && schema.get("patternProperties").is_none() {
            for (key, item) in map {
                if schema["properties"].get(key).is_none() {
                    coerce(item, &schema["additionalProperties"], root, next, budget);
                }
            }
        }
    }

    let tuple = schema["prefixItems"]
        .as_array()
        .or_else(|| schema["items"].as_array());
    if kind == Some("array") && !value.is_array() && tuple.is_none() {
        *value = Value::Array(vec![value.take()]);
    }
    if let Some(items) = value.as_array_mut() {
        for (index, item) in items.iter_mut().enumerate() {
            let sub = tuple
                .and_then(|prefix| prefix.get(index))
                .unwrap_or(&schema["items"]);
            coerce(item, sub, root, next, budget);
        }
    }
}

pub(crate) fn validate(tool: &Tool, call: &Value) -> Result<Value, String> {
    let name = call["name"].as_str().unwrap_or_default();
    let mut args = call["arguments"].clone();
    if let Some(f) = &tool.prepare {
        args = f(args)?;
    }
    if let Some(reason) = call["argumentsError"].as_str().filter(|s| !s.is_empty()) {
        return Err(format!("Invalid arguments for tool \"{name}\": {reason}"));
    }
    let schema = &tool.declaration["parameters"];
    let (original, cached) = tool
        .validator
        .get_or_init(|| (schema.clone(), compile(schema)));
    // Cloned tools share the cache, but a host can replace a clone's declaration.
    let changed;
    let validator = if original == schema {
        cached.as_ref().map_err(Clone::clone)?
    } else {
        changed = compile(schema)?;
        &changed
    };
    validate_prepared(name, schema, validator, args)
}

/// A host tool called from an extension must obey the same rules as a model call.
pub struct ArgumentValidator {
    schema: Value,
    validator: Validator,
}

impl ArgumentValidator {
    pub fn new(schema: Value) -> Result<Self, String> {
        let validator = compile(&schema)?;
        Ok(Self { schema, validator })
    }

    pub fn validate(&self, name: &str, args: Value) -> Result<Value, String> {
        validate_prepared(name, &self.schema, &self.validator, args)
    }
}

fn validate_prepared(
    name: &str,
    schema: &Value,
    validator: &Validator,
    mut args: Value,
) -> Result<Value, String> {
    if validator.is_valid(&args) {
        return Ok(args);
    }
    let prepared = args.clone();
    let mut budget = 16_384;
    coerce(&mut args, schema, schema, 0, &mut budget);
    let errors = validator
        .iter_errors(&args)
        .map(|error| {
            let pointer = error.instance_path.to_string();
            let path = if pointer.is_empty() {
                "root".to_owned()
            } else {
                pointer[1..]
                    .replace('/', ".")
                    .replace("~1", "/")
                    .replace("~0", "~")
            };
            format!("  - {path}: {error}")
        })
        .collect::<Vec<_>>();
    if errors.is_empty() {
        return Ok(args);
    }
    Err(format!(
        "Validation failed for tool \"{name}\":\n{}\n\nReceived arguments:\n{:#}",
        errors.join("\n"),
        prepared
    ))
}

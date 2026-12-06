use super::inherit_windows_architecture;
use std::{collections::BTreeMap, process::Command};

#[test]
fn forwards_only_present_architecture_values_before_spawn() {
    for (arch, wow64) in [
        (Some("from-parent"), None),
        (Some("x86"), Some("ARM64")),
        (None, None),
    ] {
        let mut command = Command::new("unused");
        command.env_clear();
        inherit_windows_architecture(&mut command, |name| {
            match name {
                "PROCESSOR_ARCHITECTURE" => arch,
                "PROCESSOR_ARCHITEW6432" => wow64,
                _ => Some("unrelated"),
            }
            .map(Into::into)
        })
        .unwrap();
        let configured: BTreeMap<_, _> = command
            .get_envs()
            .map(|(key, value)| (key.to_str().unwrap(), value.unwrap().to_str().unwrap()))
            .collect();
        let expected = [
            ("PROCESSOR_ARCHITECTURE", arch),
            ("PROCESSOR_ARCHITEW6432", wow64),
        ]
        .into_iter()
        .filter_map(|(key, value)| value.map(|value| (key, value)))
        .collect();
        assert_eq!(configured, expected);
    }
}

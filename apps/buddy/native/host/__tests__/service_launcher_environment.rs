use super::{capture_windows_host_shell_directories, inherit_windows_architecture};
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

#[test]
fn captures_only_present_standard_directories_under_internal_keys() {
    let mut command = Command::new("unused");
    command.env_clear();
    capture_windows_host_shell_directories(&mut command, |name| {
        match name {
            "WINDIR" => Some(r"D:\Windows"),
            "PROGRAMFILES(X86)" => Some(r"E:\Program Files (x86)\"),
            "PROGRAMW6432" => None,
            "PROGRAMDATA" => Some(""),
            _ => Some("untrusted-parent-value"),
        }
        .map(Into::into)
    })
    .unwrap();
    let configured: BTreeMap<_, _> = command
        .get_envs()
        .map(|(key, value)| (key.to_str().unwrap(), value.unwrap().to_str().unwrap()))
        .collect();
    assert_eq!(
        configured,
        BTreeMap::from([
            ("LEXORA_HOST_SHELL_WINDIR", r"D:\Windows"),
            (
                "LEXORA_HOST_SHELL_PROGRAMFILES(X86)",
                r"E:\Program Files (x86)\"
            ),
            ("LEXORA_HOST_SHELL_PROGRAMDATA", ""),
        ])
    );
}

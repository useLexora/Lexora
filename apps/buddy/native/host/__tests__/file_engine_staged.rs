use super::{
    io::digest,
    journal::Journal,
    operations,
    protocol::{Action, Mutation, Operation, Status},
    resources::Roots,
};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
};

struct Upload {
    roots: Roots,
    request: Mutation,
    cancelled: Arc<AtomicBool>,
    target: PathBuf,
    source: PathBuf,
    directory: tempfile::TempDir,
}

impl Upload {
    fn new(bytes: &[u8]) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let mut roots = Roots::default();
        for key in ["target", "staging"] {
            let path = directory.path().join(key);
            fs::create_dir(&path).unwrap();
            roots
                .register(key.into(), path.to_str().unwrap().into(), Arc::default())
                .unwrap();
        }
        let source = directory.path().join("staging/input");
        fs::write(&source, bytes).unwrap();
        Self {
            roots,
            request: Mutation {
                operation_id: uuid::Uuid::new_v4().to_string(),
                root: "target".into(),
                path: "output".into(),
                lease_id: None,
                action: Action::WriteFile {
                    staging_root: "staging".into(),
                    staging_path: "input".into(),
                    size: bytes.len() as u64,
                    sha256: digest(bytes),
                    expected: None,
                },
            },
            cancelled: Arc::default(),
            target: directory.path().join("target/output"),
            source,
            directory,
        }
    }

    fn temporary(&self) -> PathBuf {
        self.target
            .with_file_name(format!(".lexora-{}.stage", self.request.operation_id))
    }

    fn publish(&self, progress: impl Fn(u64)) -> Operation {
        let mut journal = Journal::open(&self.directory.path().join("journal")).unwrap();
        let claims = operations::claims(&self.roots, &self.request).unwrap();
        operations::execute(
            &self.roots,
            &mut journal,
            &self.request,
            &claims,
            &self.cancelled,
            &progress,
        )
        .unwrap()
    }
}

#[test]
fn invalid_content_is_not_published_or_retried_after_restart() {
    for bytes in [b"wrong".as_slice(), b"longer"] {
        let upload = Upload::new(b"right");
        fs::write(&upload.source, bytes).unwrap();
        let failed = upload.publish(|_| {});
        assert_eq!(failed.status, Status::NotApplied);
        assert_eq!(failed.error.as_deref(), Some("FILE_INVALID_REQUEST"));
        assert!(!upload.temporary().exists());
        fs::write(&upload.source, b"right").unwrap();
        assert_eq!(upload.publish(|_| {}).status, Status::NotApplied);
        assert!(!upload.target.exists());
    }
}

#[test]
fn a_valid_prefix_is_not_enough_when_the_staged_file_grows() {
    use std::io::Write;
    let upload = Upload::new(b"verified");
    let result = upload.publish(|_| {
        fs::OpenOptions::new()
            .append(true)
            .open(&upload.source)
            .unwrap()
            .write_all(b"extra")
            .unwrap();
    });
    assert_eq!(result.status, Status::NotApplied);
    assert_eq!(result.error.as_deref(), Some("FILE_INVALID_REQUEST"));
    assert!(!upload.temporary().exists());
    assert!(!upload.target.exists());
}

#[cfg(unix)]
#[test]
fn links_to_another_file_are_not_accepted_as_private_uploads() {
    let upload = Upload::new(b"private");
    let other = upload.directory.path().join("other");
    fs::hard_link(&upload.source, &other).unwrap();
    let result = upload.publish(|_| {});
    assert_eq!(result.status, Status::NotApplied);
    assert_eq!(result.error.as_deref(), Some("FILE_UNSUPPORTED"));
    assert!(!upload.target.exists());
    assert_eq!(fs::read(other).unwrap(), b"private");
}

#[cfg(target_os = "linux")]
#[test]
fn large_upload_checks_cancellation_and_both_grants_between_chunks() {
    use std::sync::atomic::Ordering;
    let size = (1_u64 << 31) + 1;
    for revoke in [None, Some("staging"), Some("target")] {
        let mut upload = Upload::new(b"");
        fs::File::create(&upload.source)
            .unwrap()
            .set_len(size)
            .unwrap();
        if let Action::WriteFile { size: declared, .. } = &mut upload.request.action {
            *declared = size;
        }
        let result = upload.publish(|chunk| {
            assert!((1..=1024 * 1024).contains(&chunk));
            assert!(!upload.target.exists());
            assert!(upload.temporary().exists());
            if let Some(key) = revoke {
                upload
                    .roots
                    .get(key)
                    .unwrap()
                    .revoked
                    .store(true, Ordering::SeqCst);
            } else {
                upload.cancelled.store(true, Ordering::SeqCst);
            }
        });
        assert_eq!(result.status, Status::NotApplied);
        assert_eq!(
            result.error.as_deref(),
            Some(if revoke.is_some() {
                "FILE_PERMISSION_REVOKED"
            } else {
                "FILE_OPERATION_CANCELLED"
            })
        );
        assert!(!upload.target.exists());
        assert!(!upload.temporary().exists());
        assert_eq!(fs::metadata(&upload.source).unwrap().len(), size);
    }
}

#[test]
fn occupied_destination_is_not_overwritten_and_only_our_stage_is_removed() {
    let upload = Upload::new(b"verified");
    let record = upload.publish(|_| fs::write(&upload.target, b"foreign").unwrap());
    assert_eq!(record.status, Status::NotApplied);
    assert_eq!(record.error.as_deref(), Some("FILE_CONFLICT"));
    assert_eq!(fs::read(&upload.target).unwrap(), b"foreign");
    assert!(!upload.temporary().exists());
}

#[cfg(unix)]
#[test]
fn replaced_stage_is_neither_published_nor_deleted() {
    let upload = Upload::new(b"verified");
    let record = upload.publish(|_| {
        fs::remove_file(upload.temporary()).unwrap();
        fs::write(upload.temporary(), b"foreign!").unwrap();
    });
    assert_eq!(record.status, Status::NeedsRecovery);
    assert_eq!(fs::read(upload.temporary()).unwrap(), b"foreign!");
    assert!(!upload.target.exists());
}

#[cfg(unix)]
#[test]
fn replaced_parent_cannot_redirect_publication_outside_the_authorized_directory() {
    let mut upload = Upload::new(b"verified");
    upload.request.path = "sub/output".into();
    let parent = upload.target.with_file_name("sub");
    let outside = upload.directory.path().join("outside");
    fs::create_dir(&parent).unwrap();
    let record = upload.publish(|_| {
        fs::rename(&parent, &outside).unwrap();
        fs::create_dir(&parent).unwrap();
    });
    assert_eq!(record.status, Status::NotApplied);
    assert_eq!(fs::read_dir(parent).unwrap().count(), 0);
    assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
}

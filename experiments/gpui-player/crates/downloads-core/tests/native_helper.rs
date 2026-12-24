use downloads_core::{EngineClient, Error, Metadata};
use std::path::PathBuf;

#[test]
#[ignore = "set SINGZ_GPUI_TORRENT_TEST_HELPER to the release helper built by scripts/build-gpui-torrent.py"]
fn producer_helper_accepts_the_rust_codec_and_releases_the_root() {
    let helper = PathBuf::from(
        std::env::var_os("SINGZ_GPUI_TORRENT_TEST_HELPER")
            .expect("path to the release build of singz-gpui-torrent"),
    );
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("queue");
    let mut client = EngineClient::new(helper.clone(), root.clone());
    assert!(client.queue().unwrap().downloads.is_empty());
    assert!(client.status().unwrap().is_none());
    let metadata = Metadata::from_bytes(
        b"d4:infod6:lengthi4e4:name10:first.flac12:piece lengthi16384e6:pieces20:abcdefghijklmnopqrstee".to_vec(),
    )
    .unwrap();
    let inspected = client.inspect("12345", &metadata).unwrap();
    assert_eq!(inspected.files.len(), 1);
    assert_eq!(inspected.files[0].name, "first.flac");
    assert_eq!(inspected.files[0].size, 4);
    assert!(!root.join("partial").exists());
    let invalid = Metadata::from_base64("ZGU=").unwrap();
    assert!(matches!(
        client.inspect("12345", &invalid),
        Err(Error::Helper { code, .. }) if code == "engine"
    ));

    let mut other = EngineClient::new(helper, root);
    assert!(matches!(other.queue(), Err(Error::Helper { code, .. }) if code == "root-busy"));
    client.shutdown();
    assert!(other.queue().unwrap().downloads.is_empty());
    drop(other);
}

//! Long-lived helper registration. Keep a registration until, but never past,
//! the operation that reaps its child, preventing PID reuse while registered.
use std::{
    process::{Child, Command, ExitStatus},
    sync::{Mutex, OnceLock},
};

/// Start a console program without its console window. SingZ has no console of
/// its own on Windows, so any other start shows a black window and takes focus.
pub fn windowless(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}

struct Entry {
    id: u32,
    #[cfg(windows)]
    handle: usize,
}
static CHILDREN: OnceLock<Mutex<Vec<Entry>>> = OnceLock::new();
fn children() -> &'static Mutex<Vec<Entry>> {
    CHILDREN.get_or_init(|| Mutex::new(Vec::new()))
}

pub struct Registration {
    id: u32,
}
impl Registration {
    pub fn new(child: &Child) -> std::io::Result<Self> {
        let id = child.id();
        let mut entries = children().lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(windows)]
        let handle = windows::register(child)?;
        entries.push(Entry {
            id,
            #[cfg(windows)]
            handle,
        });
        Ok(Self { id })
    }
    pub fn try_wait(&mut self, child: &mut Child) -> std::io::Result<Option<ExitStatus>> {
        let mut entries = children().lock().unwrap_or_else(|e| e.into_inner());
        let status = child.try_wait()?;
        if status.is_some() {
            remove(&mut entries, self.id);
        }
        Ok(status)
    }
    pub fn wait(&mut self, child: &mut Child) -> std::io::Result<ExitStatus> {
        // Remove before reaping; no recycled PID can remain in the registry.
        let mut entries = children().lock().unwrap_or_else(|e| e.into_inner());
        remove(&mut entries, self.id);
        drop(entries);
        child.wait()
    }
}
fn remove(entries: &mut Vec<Entry>, id: u32) {
    if let Some(index) = entries.iter().position(|e| e.id == id) {
        let entry = entries.swap_remove(index);
        #[cfg(windows)]
        windows::close(entry.handle);
        #[cfg(not(windows))]
        let _ = entry;
    }
}
impl downloads_core::ChildRegistration for Registration {
    fn try_wait(&mut self, child: &mut Child) -> std::io::Result<Option<ExitStatus>> {
        Self::try_wait(self, child)
    }

    fn wait(&mut self, child: &mut Child) -> std::io::Result<ExitStatus> {
        Self::wait(self, child)
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        remove(
            &mut children().lock().unwrap_or_else(|e| e.into_inner()),
            self.id,
        );
    }
}
/// Best effort in a panic hook: never wait for a possibly poisoned/held mutex.
pub fn kill_all() {
    let entries = match children().try_lock() {
        Ok(entries) => entries,
        Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return,
    };
    for entry in entries.iter() {
        #[cfg(unix)]
        unsafe {
            libc::kill(entry.id as libc::pid_t, libc::SIGKILL);
        }
        #[cfg(windows)]
        windows::kill(entry.handle);
    }
}

#[cfg(windows)]
mod windows {
    use std::{ffi::c_void, os::windows::io::AsRawHandle, process::Child, sync::OnceLock};
    type Handle = *mut c_void;
    #[repr(C)]
    struct Basic {
        per_process: i64,
        per_job: i64,
        limit: u32,
        min: usize,
        max: usize,
        active: u32,
        affinity: usize,
        priority: u32,
        scheduling: u32,
    }
    #[repr(C)]
    struct Io {
        read_ops: u64,
        write_ops: u64,
        other_ops: u64,
        read_bytes: u64,
        write_bytes: u64,
        other_bytes: u64,
    }
    #[repr(C)]
    struct Extended {
        basic: Basic,
        io: Io,
        process_memory: usize,
        job_memory: usize,
        peak_process: usize,
        peak_job: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: Handle, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn DuplicateHandle(
            source: Handle,
            handle: Handle,
            target: Handle,
            result: *mut Handle,
            access: u32,
            inherit: i32,
            options: u32,
        ) -> i32;
        fn TerminateProcess(process: Handle, exit: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }
    static JOB: OnceLock<Result<usize, String>> = OnceLock::new();
    fn job() -> std::io::Result<Handle> {
        let value = JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let mut info: Extended = std::mem::zeroed();
            info.basic.limit = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if SetInformationJobObject(
                job,
                9,
                &info as *const _ as _,
                std::mem::size_of::<Extended>() as u32,
            ) == 0
            {
                CloseHandle(job);
                return Err(std::io::Error::last_os_error().to_string());
            }
            Ok(job as usize)
        });
        value
            .as_ref()
            .map(|v| *v as Handle)
            .map_err(|e| std::io::Error::other(e.clone()))
    }
    pub fn register(child: &Child) -> std::io::Result<usize> {
        unsafe {
            let raw = child.as_raw_handle() as Handle;
            let mut copy = std::ptr::null_mut();
            let current = GetCurrentProcess();
            if DuplicateHandle(current, raw, current, &mut copy, 0, 0, 2) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            let job = match job() {
                Ok(job) => job,
                Err(error) => {
                    CloseHandle(copy);
                    return Err(error);
                }
            };
            if AssignProcessToJobObject(job, copy) == 0 {
                CloseHandle(copy);
                return Err(std::io::Error::last_os_error());
            }
            Ok(copy as usize)
        }
    }
    pub fn close(handle: usize) {
        unsafe {
            CloseHandle(handle as Handle);
        }
    }
    pub fn kill(handle: usize) {
        unsafe {
            TerminateProcess(handle as Handle, 1);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, fs, path::Path};

    /// Direct program starts per file. Each one hides its own console window,
    /// starts SingZ itself, or exists only on macOS and Linux. Everything else
    /// goes through `windowless`; raise a number only after checking that.
    const DIRECT_STARTS: [(&str, usize); 19] = [
        ("analysis/analyze_provenance.rs", 1),
        ("analysis/beat_analysis.rs", 4),
        ("analysis/engine_status.rs", 1),
        ("analysis/model_install.rs", 3),
        ("audio/audio_devices.rs", 1),
        ("audio/integration.rs", 4),
        ("desktop/diagnostics_system.rs", 1),
        ("desktop/process_registry.rs", 1),
        ("desktop/system_motion.rs", 1),
        ("desktop/updater_apply.rs", 2),
        ("desktop/updater_manifest.rs", 1),
        ("desktop/updater_stage.rs", 3),
        ("library/project_analysis.rs", 1),
        ("library/project_key.rs", 2),
        ("library/source_jobs.rs", 2),
        ("library/stem_export.rs", 1),
        ("lyrics/lyrics_align.rs", 2),
        ("lyrics/lyrics_envelope.rs", 1),
        ("ui/waveform_measure.rs", 1),
    ];

    /// Counts the whole file except its inline test modules, which end at the
    /// first closing brace in column 0.
    fn direct_starts(text: &str) -> usize {
        let mut starts = 0;
        let mut lines = text.lines().peekable();
        while let Some(line) = lines.next() {
            let inline_tests = line == "#[cfg(test)]"
                && lines.peek().is_some_and(|next| {
                    next.contains('{') && next.split_whitespace().any(|word| word == "mod")
                });
            if inline_tests {
                if !lines.next().unwrap().ends_with('}') {
                    lines.by_ref().find(|line| *line == "}");
                }
            } else {
                starts += line.matches("Command::new(").count();
            }
        }
        starts
    }

    #[test]
    fn code_after_test_modules_is_counted() {
        let start = "let c = Command::new(\"reg\");\r\n";
        for tests in ["#[path = \"x.rs\"]\r\nmod x;\r\n", "mod x { fn y() {} }\r\n"] {
            assert_eq!(direct_starts(&format!("{start}#[cfg(test)]\r\n{tests}{start}")), 2);
        }
        let inline = format!("#[cfg(test)]\r\npub(super) mod x {{\r\n    {start}}}\r\n{start}");
        assert_eq!(direct_starts(&inline), 1);
    }

    fn collect(root: &Path, dir: &Path, found: &mut BTreeMap<String, usize>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_str().unwrap();
            if path.is_dir() {
                if name != "ui_tests" {
                    collect(root, &path, found);
                }
            } else if name.ends_with(".rs") && !name.ends_with("tests.rs") {
                let starts = direct_starts(&fs::read_to_string(&path).unwrap());
                if starts > 0 {
                    let relative = path.strip_prefix(root).unwrap().to_str().unwrap();
                    found.insert(relative.replace('\\', "/"), starts);
                }
            }
        }
    }

    #[test]
    fn console_programs_start_without_a_window() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut found = BTreeMap::new();
        collect(&root, &root, &mut found);
        let expected = DIRECT_STARTS.map(|(file, count)| (file.to_owned(), count)).into();
        assert_eq!(found, expected, "start console programs with process_registry::windowless");
    }
}

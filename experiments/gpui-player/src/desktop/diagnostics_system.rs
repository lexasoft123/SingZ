//! Launch diagnostics. Platform queries run off the UI thread.
use super::{Config, Sink, Level, short_path};
use std::{path::Path, process::Command, thread};

pub fn startup(sink: Sink, config: &Config, user_data: &Path, displays: &str) {
    let models = crate::model_catalog::Config::source();
    sink.log("app", &format!("SingZ {} on {}-{} — native GPUI", version_label(config), config.platform, config.arch), Level::Info);
    sink.log("app", &format!("userData: {} · models: {} · pack: {}",
        short_path(user_data), short_path(&models.models), short_path(&models.pack)), Level::Info);
    sink.log("hw", &format!("displays: {displays}"), Level::Info);
    let config = config.clone();
    thread::spawn(move || {
        let host = system_info();
        let threads = std::thread::available_parallelism()
            .map(|n| n.to_string()).unwrap_or_else(|_| "unknown".into());
        sink.log("hw", &format!(
            "{} {} {} · {} · {threads} threads · {} RAM",
            config.platform, host.release, config.arch, host.cpu, host.ram,
        ), Level::Info);
        for gpu in host.gpu {
            sink.log("hw", &format!("gpu: {gpu}"), Level::Info);
        }
    });
}

pub(super) fn version_label(config: &Config) -> String {
    let mut version = config.version.clone();
    if let Some(commit) = config.source_commit.filter(|commit| {
        matches!(commit.len(), 40 | 64) && commit.bytes().all(|byte| byte.is_ascii_hexdigit())
    }) {
        version.push_str(&format!(" ({})", &commit[..8]));
    }
    version
}

struct Host {
    release: String,
    cpu: String,
    ram: String,
    gpu: Vec<String>,
}

fn output(program: &str, args: &[&str]) -> Option<String> {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let out = command.args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn gigabytes(bytes: Option<u64>) -> String {
    bytes.map(|value| format!("{:.0} GB", value as f64 / (1_u64 << 30) as f64))
        .unwrap_or_else(|| "unknown".into())
}

#[cfg(target_os = "macos")]
fn system_info() -> Host {
    let sysctl = |name| output("/usr/sbin/sysctl", &["-n", name]);
    let mut gpu = output("/usr/sbin/system_profiler", &["SPDisplaysDataType", "-detailLevel", "mini", "-json"])
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
        .and_then(|json| json["SPDisplaysDataType"].as_array().cloned())
        .unwrap_or_default().into_iter()
        .filter_map(|row| row["sppci_model"].as_str().or_else(|| row["_name"].as_str()).map(str::to_owned))
        .collect::<Vec<_>>();
    // The loaded accelerator publishes its source version in the IORegistry.
    // With multiple GPUs there is no reliable association with profiler rows.
    if let [model] = gpu.as_mut_slice() {
        if let Some(registry) = output("/usr/sbin/ioreg", &["-r", "-c", "IOAccelerator", "-d", "1"]) {
            let mut versions = registry.lines().filter_map(|line| {
                let version = line.trim().strip_prefix("\"IOSourceVersion\" = \"")?.strip_suffix('"')?;
                (!version.is_empty() && version.bytes().all(|b| b.is_ascii_digit() || b == b'.')).then_some(version)
            });
            if let Some(version) = versions.next() {
                if versions.all(|other| other == version) {
                    model.push_str(&format!(" · driver v{version}"));
                }
            }
        }
    }
    Host {
        release: sysctl("kern.osrelease").unwrap_or_else(|| "unknown".into()),
        cpu: sysctl("machdep.cpu.brand_string").unwrap_or_else(|| "unknown cpu".into()),
        ram: gigabytes(sysctl("hw.memsize").and_then(|value| value.parse().ok())),
        gpu: if gpu.is_empty() { vec!["info unavailable".into()] } else { gpu },
    }
}

#[cfg(target_os = "linux")]
fn system_info() -> Host {
    let fields = |path, key| {
        std::fs::read_to_string(path).ok()?.lines().find_map(|line| {
            let (left, right) = line.split_once(':')?;
            (left.trim() == key).then(|| right.trim().to_owned())
        })
    };
    let ram = fields("/proc/meminfo", "MemTotal")
        .and_then(|field| field.split_whitespace().next()?.parse::<u64>().ok())
        .and_then(|kb| kb.checked_mul(1024));
    let gpu = output("lspci", &["-Dnn"]).unwrap_or_default().lines()
        .filter(|line| line.contains("VGA compatible controller") || line.contains("3D controller"))
        .filter_map(|line| {
            let (address, description) = line.split_once(' ')?;
            let (_, label) = description.split_once(": ")?;
            if !address.contains(':') || !address.bytes().all(|b| b.is_ascii_hexdigit() || matches!(b, b':' | b'.')) {
                return Some(label.to_owned());
            }
            let module_version = Path::new("/sys/bus/pci/devices").join(address).join("driver/module/version");
            let version = std::fs::read_to_string(module_version).ok();
            let version = version.as_deref().map(str::trim).filter(|version| {
                !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            });
            Some(match version {
                Some(version) => format!("{label} · driver v{version}"),
                None => label.to_owned(),
            })
        })
        .collect::<Vec<_>>();
    Host {
        release: output("uname", &["-r"]).unwrap_or_else(|| "unknown".into()),
        cpu: fields("/proc/cpuinfo", "model name").or_else(|| fields("/proc/cpuinfo", "Model"))
            .unwrap_or_else(|| "unknown cpu".into()),
        ram: gigabytes(ram),
        gpu: if gpu.is_empty() { vec!["info unavailable".into()] } else { gpu },
    }
}

#[cfg(windows)]
fn system_info() -> Host {
    let script = concat!(
        "$os = Get-CimInstance Win32_OperatingSystem; ",
        "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1; ",
        "$gpu = @(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + $(if ($_.DriverVersion -match '^[0-9.]+$') { ' · driver v' + $_.DriverVersion }) }); ",
        "@{ release = $os.Version; cpu = $cpu.Name; ram = ([long]$os.TotalVisibleMemorySize * 1024); gpu = $gpu } | ConvertTo-Json -Compress",
    );
    let report = output("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", script])
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
        .unwrap_or_default();
    let gpu = report["gpu"].as_array().into_iter().flatten()
        .filter_map(|name| name.as_str().map(str::to_owned)).collect::<Vec<_>>();
    Host {
        release: report["release"].as_str().unwrap_or("unknown").into(),
        cpu: report["cpu"].as_str().unwrap_or("unknown cpu").trim().into(),
        ram: gigabytes(report["ram"].as_u64()),
        gpu: if gpu.is_empty() { vec!["info unavailable".into()] } else { gpu },
    }
}

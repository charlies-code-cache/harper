//! Harper Plus: whether the Mac is running on battery, so background AI work can pause.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a power-source reading is trusted before asking the OS again.
const RECHECK: Duration = Duration::from_secs(15);

static CACHE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);

/// True while the Mac draws from its battery. Cheap: the OS is asked at most every 15 seconds.
pub fn on_battery() -> bool {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, value)) = *cache
        && at.elapsed() < RECHECK
    {
        return value;
    }
    let value = query();
    *cache = Some((Instant::now(), value));
    value
}

#[cfg(target_os = "macos")]
fn query() -> bool {
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
        fn IOPSGetProvidingPowerSourceType(snapshot: CFTypeRef) -> CFStringRef;
    }

    unsafe {
        let info = IOPSCopyPowerSourcesInfo();
        if info.is_null() {
            return false;
        }
        let kind = IOPSGetProvidingPowerSourceType(info);
        let battery =
            !kind.is_null() && CFString::wrap_under_get_rule(kind).to_string() == "Battery Power";
        CFRelease(info);
        battery
    }
}

#[cfg(not(target_os = "macos"))]
fn query() -> bool {
    false
}

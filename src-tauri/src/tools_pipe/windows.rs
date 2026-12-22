use std::{
    ffi::OsString,
    io,
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::PathBuf,
    ptr::null_mut,
    sync::Arc,
};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::{
    Foundation::{FILETIME, HANDLE, HWND, LocalFree, POINT, RECT, WAIT_TIMEOUT},
    Graphics::Gdi::ScreenToClient,
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        },
        GetTokenInformation, RevertToSelf, SECURITY_ATTRIBUTES, TOKEN_GROUPS,
        TOKEN_INFORMATION_CLASS, TOKEN_QUERY, TOKEN_STATISTICS, TOKEN_USER, TokenLogonSid,
        TokenStatistics, TokenUser,
    },
    System::{
        Pipes::{
            GetNamedPipeClientProcessId, GetNamedPipeClientSessionId, ImpersonateNamedPipeClient,
        },
        RemoteDesktop::ProcessIdToSessionId,
        Threading::{
            GetCurrentProcess, GetCurrentProcessId, GetCurrentThread, GetProcessTimes, OpenProcess,
            OpenProcessToken, OpenThreadToken, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW, WaitForSingleObject,
        },
    },
    UI::{
        HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext},
        WindowsAndMessaging::{
            GA_ROOT, GetAncestor, GetClientRect, GetWindowThreadProcessId, WindowFromPhysicalPoint,
        },
    },
};

#[derive(PartialEq, Eq)]
struct Logon {
    auth: (i32, u32),
    user: String,
    sid: String,
}

fn with_token_information<T>(
    token: &OwnedHandle,
    class: TOKEN_INFORMATION_CLASS,
    read: impl FnOnce(*const usize, u32) -> io::Result<T>,
) -> io::Result<T> {
    let mut buffer = [0_usize; 128];
    let mut length = 0;
    let ok = unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            class,
            buffer.as_mut_ptr().cast(),
            size_of_val(&buffer) as u32,
            &mut length,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    read(buffer.as_ptr(), length)
}

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

fn sid_string(sid: windows_sys::Win32::Security::PSID) -> io::Result<String> {
    let mut ptr = null_mut();
    if sid.is_null() || unsafe { ConvertSidToStringSidW(sid, &mut ptr) } == 0 {
        return Err(denied());
    }
    let mut length = 0;
    // ConvertSidToStringSidW returns a null-terminated allocation owned by LocalFree.
    unsafe {
        while *ptr.add(length) != 0 {
            length += 1;
        }
        let value = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, length));
        LocalFree(ptr.cast());
        Ok(value)
    }
}

fn logon(token: &OwnedHandle) -> io::Result<Logon> {
    let auth = with_token_information(token, TokenStatistics, |ptr, size| {
        if (size as usize) < size_of::<TOKEN_STATISTICS>() {
            return Err(denied());
        }
        let id = unsafe { (*ptr.cast::<TOKEN_STATISTICS>()).AuthenticationId };
        Ok((id.HighPart, id.LowPart))
    })?;
    let user = with_token_information(token, TokenUser, |ptr, size| {
        if (size as usize) < size_of::<TOKEN_USER>() {
            return Err(denied());
        }
        sid_string(unsafe { (*ptr.cast::<TOKEN_USER>()).User.Sid })
    })?;
    let sid = with_token_information(token, TokenLogonSid, |ptr, size| {
        if (size as usize) < size_of::<TOKEN_GROUPS>() {
            return Err(denied());
        }
        let group = unsafe { &*ptr.cast::<TOKEN_GROUPS>() };
        if group.GroupCount != 1 {
            return Err(denied());
        }
        sid_string(group.Groups[0].Sid)
    })?;
    Ok(Logon { auth, user, sid })
}

fn process_logon(handle: HANDLE) -> io::Result<Logon> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(handle, TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    logon(&unsafe { OwnedHandle::from_raw_handle(token) })
}

fn pipe_logon(handle: HANDLE) -> io::Result<Logon> {
    if unsafe { ImpersonateNamedPipeClient(handle) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // This section must remain synchronous. Restore the original token
    // before observing the result or returning to the runtime.
    let mut token = null_mut();
    let opened = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token) };
    if unsafe { RevertToSelf() } == 0 {
        std::process::abort();
    }
    if opened == 0 {
        return Err(denied());
    }
    logon(&unsafe { OwnedHandle::from_raw_handle(token) })
}

pub(super) struct Security {
    logon: Logon,
    session: u32,
}

pub(super) struct Peer {
    process: OwnedHandle,
    pub(super) pid: u32,
    creation: (u32, u32),
    image: PathBuf,
}

impl Peer {
    pub(super) fn alive(&self) -> bool {
        unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) == WAIT_TIMEOUT }
    }

    pub(super) fn same(&self, other: &Self) -> bool {
        self.pid == other.pid
            && self.creation == other.creation
            && self.image == other.image
            && self.alive()
            && other.alive()
    }

    pub(super) fn image(&self) -> String {
        self.image.to_string_lossy().into_owned()
    }
}

impl Security {
    pub(super) fn current() -> io::Result<Self> {
        let logon = process_logon(unsafe { GetCurrentProcess() })?;
        let mut session = 0;
        if unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { logon, session })
    }

    pub(super) fn create_pipe(
        &self,
        name: &str,
        first: bool,
        max_connections: usize,
    ) -> io::Result<NamedPipeServer> {
        // The logon SID is unique to the current login. Peer checks also
        // require the same user, authentication ID and desktop session.
        let descriptor: Vec<u16> = format!("D:P(A;;GA;;;{})", self.logon.sid)
            .encode_utf16()
            .chain([0])
            .collect();
        let mut raw = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                descriptor.as_ptr(),
                1,
                &mut raw,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: raw,
            bInheritHandle: 0,
        };
        let result = unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .max_instances(max_connections)
                .in_buffer_size(16 * 1024)
                .out_buffer_size(4096)
                .create_with_security_attributes_raw(
                    name,
                    (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
                )
        };
        unsafe {
            LocalFree(raw.cast());
        }
        result
    }

    pub(super) fn peer(&self, pipe: &NamedPipeServer) -> io::Result<Arc<Peer>> {
        let handle = pipe.as_raw_handle();
        let mut pid = 0;
        let mut session = 0;
        if unsafe {
            GetNamedPipeClientProcessId(handle, &mut pid) == 0
                || GetNamedPipeClientSessionId(handle, &mut session) == 0
        } || session != self.session
            || pipe_logon(handle)? != self.logon
        {
            return Err(denied());
        }
        // PROCESS_QUERY_LIMITED_INFORMATION plus SYNCHRONIZE for lifetime pinning.
        let process =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | 0x00100000, 0, pid) };
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let process = unsafe { OwnedHandle::from_raw_handle(process) };
        let raw = process.as_raw_handle();
        if process_logon(raw)? != self.logon
            || unsafe { ProcessIdToSessionId(pid, &mut session) } == 0
            || session != self.session
        {
            return Err(denied());
        }
        let mut path = vec![0_u16; 32768];
        let mut size = path.len() as u32;
        if unsafe { QueryFullProcessImageNameW(raw, 0, path.as_mut_ptr(), &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let image = PathBuf::from(OsString::from_wide(&path[..size as usize]));
        if !image
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("tools-workbench.exe"))
        {
            return Err(denied());
        }
        let (mut create, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        if unsafe { GetProcessTimes(raw, &mut create, &mut exit, &mut kernel, &mut user) } == 0
            || unsafe { WaitForSingleObject(raw, 0) } != WAIT_TIMEOUT
        {
            return Err(denied());
        }
        Ok(Arc::new(Peer {
            process,
            pid,
            creation: (create.dwHighDateTime, create.dwLowDateTime),
            image,
        }))
    }
}

pub(super) fn physical_hit(root: usize, x: i32, y: i32) -> Option<(i32, i32)> {
    unsafe {
        let previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if previous.is_null() {
            return None;
        }
        let result = physical_hit_inner(root as HWND, POINT { x, y });
        SetThreadDpiAwarenessContext(previous);
        result
    }
}

unsafe fn physical_hit_inner(root: HWND, mut point: POINT) -> Option<(i32, i32)> {
    // SAFETY: Only coordinates and actual window handles are passed to Win32.
    unsafe {
        let mut pid = 0;
        if GetWindowThreadProcessId(root, &mut pid) == 0 || pid != GetCurrentProcessId() {
            return None;
        }
        let hit = WindowFromPhysicalPoint(point);
        if hit.is_null()
            || GetAncestor(hit, GA_ROOT) != root
            || ScreenToClient(root, &mut point) == 0
        {
            return None;
        }
        let mut bounds = RECT::default();
        if GetClientRect(root, &mut bounds) == 0
            || point.x < bounds.left
            || point.y < bounds.top
            || point.x >= bounds.right
            || point.y >= bounds.bottom
        {
            return None;
        }
        Some((point.x, point.y))
    }
}

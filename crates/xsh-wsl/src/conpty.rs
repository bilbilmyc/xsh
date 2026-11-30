//! Win32 pseudo console ownership. Console handles require ClosePseudoConsole,
//! whereas the process and pipe handles follow the standard OwnedHandle rules.
use anyhow::{Context, Result, ensure};
use std::ffi::{OsStr, OsString};
use std::io::{self, PipeReader, PipeWriter};
use std::mem::{size_of, size_of_val};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Console::{
    COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};
use xsh_domain::output_flow::TERMINAL_OUTPUT_CHUNK_BYTES;

pub(crate) fn system_executable(name: &str) -> Result<PathBuf> {
    let mut buffer = [0u16; 32768];
    // Win32 writes at most buffer.len() UTF-16 units and reports the length.
    let len = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    ensure!(len > 0 && len < buffer.len(), "无法获取 Windows 系统目录");
    Ok(PathBuf::from(OsString::from_wide(&buffer[..len])).join(name))
}

fn dimensions(cols: u16, rows: u16) -> Result<COORD> {
    ensure!(cols != 0 && rows != 0, "终端尺寸必须大于零");
    Ok(COORD {
        X: cols.try_into()?,
        Y: rows.try_into()?,
    })
}

pub(crate) struct Console(HPCON);

impl Console {
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        // This console is alive, and the caller serializes resize with close.
        let result = unsafe { ResizePseudoConsole(self.0, dimensions(cols, rows)?) };
        ensure!(result >= 0, "调整 WSL 终端窗口失败 (0x{result:08x})");
        Ok(())
    }
}
impl Drop for Console {
    fn drop(&mut self) {
        // The output pipe is drained separately or already closed.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

pub(crate) struct Process(OwnedHandle);

impl Process {
    pub fn wait(&self) -> io::Result<u32> {
        let handle = self.0.as_raw_handle() as HANDLE;
        let mut status = 0;
        // The owned process handle stays live across both calls.
        unsafe {
            if WaitForSingleObject(handle, INFINITE) != WAIT_OBJECT_0
                || GetExitCodeProcess(handle, &mut status) == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(status)
    }
    pub fn terminate(&self) {
        // Only the process we created is targeted. It may already have exited.
        unsafe { TerminateProcess(self.0.as_raw_handle(), 1) };
    }
}

// CreateProcessW takes a writable command line as a single string. Encode
// each argv element separately, including quotes and trailing backslashes.
fn append_arg(command: &mut Vec<u16>, arg: &OsStr) {
    if !command.is_empty() {
        command.push(32);
    }
    // wsl.exe parses flags from the raw command line. Quotes are only
    // appropriate for values which actually require them.
    if !arg.is_empty() && !arg.encode_wide().any(|ch| matches!(ch, 9 | 32 | 34)) {
        command.extend(arg.encode_wide());
        return;
    }
    command.push(34);
    let mut slashes = 0;
    for unit in arg.encode_wide() {
        if unit == 92 {
            slashes += 1;
        } else {
            let count = if unit == 34 { slashes * 2 + 1 } else { slashes };
            command.extend(std::iter::repeat_n(92, count));
            command.push(unit);
            slashes = 0;
        }
    }
    command.extend(std::iter::repeat_n(92, slashes * 2));
    command.push(34);
}

struct AttributeList(Vec<usize>);

impl AttributeList {
    fn for_console(console: &Console) -> io::Result<Self> {
        let mut len = 0usize;
        // First query the size, then keep pointer-aligned, stable storage
        // until DeleteProcThreadAttributeList runs.
        unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut len) };
        if len == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut words = vec![0usize; len.div_ceil(size_of::<usize>())];
        let list = words.as_mut_ptr().cast();
        if unsafe { InitializeProcThreadAttributeList(list, 1, 0, &mut len) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let attrs = Self(words);
        // For PSEUDOCONSOLE Win32 expects the HPCON value, not its address.
        if unsafe {
            UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                console.0 as *const _,
                size_of::<HPCON>(),
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(attrs)
    }
    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
}
impl Drop for AttributeList {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

pub(crate) struct Hosted {
    pub output: PipeReader,
    pub input: PipeWriter,
    pub console: Console,
    pub process: Process,
}

fn output_pipe() -> io::Result<(PipeReader, PipeWriter)> {
    let mut read = null_mut();
    let mut write = null_mut();
    // Ask Windows for room for one IPC chunk. The default anonymous pipe
    // splits a large ConPTY screen update into many ~4 KiB host reads.
    if unsafe {
        CreatePipe(
            &mut read,
            &mut write,
            null(),
            TERMINAL_OUTPUT_CHUNK_BYTES as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // A successful CreatePipe transfers unique ownership of both handles.
    unsafe {
        Ok((
            PipeReader::from_raw_handle(read),
            PipeWriter::from_raw_handle(write),
        ))
    }
}

pub(crate) fn start(executable: &Path, args: &[String], cols: u16, rows: u16) -> Result<Hosted> {
    let size = dimensions(cols, rows)?;
    let (stdin, writer) = io::pipe()?;
    let (reader, stdout) = output_pipe()?;
    let mut value = 0;
    // CreatePseudoConsole duplicates the passed ends. Keep them alive until
    // the child attaches, then this frame releases them.
    let result = unsafe {
        CreatePseudoConsole(
            size,
            stdin.as_raw_handle(),
            stdout.as_raw_handle(),
            0,
            &mut value,
        )
    };
    ensure!(result >= 0, "创建 Windows 伪控制台失败 (0x{result:08x})");
    let console = Console(value);
    // On failure drop the output reader before closing the pseudo console.
    let output = reader;
    let mut attrs = AttributeList::for_console(&console)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of_val(&startup) as u32;
    // Explicitly detach the parent's standard streams. A desktop launched
    // from redirected pipes would otherwise leak WSL output into those pipes.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    startup.lpAttributeList = attrs.as_ptr();
    let executable_wide: Vec<_> = executable
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut command = Vec::new();
    append_arg(&mut command, executable.as_os_str());
    for arg in args {
        append_arg(&mut command, OsStr::new(arg));
    }
    ensure!(
        !command.contains(&0) && command.len() < 32767,
        "WSL 启动参数过长或含有空字符"
    );
    command.push(0);
    let mut proc = PROCESS_INFORMATION::default();
    // Do not inherit ambient handles or shell-expand arguments.
    if unsafe {
        CreateProcessW(
            executable_wide.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT,
            null(),
            null(),
            &startup.StartupInfo,
            &mut proc,
        )
    } == 0
    {
        return Err(io::Error::last_os_error()).context("无法启动终端进程");
    }
    // Both handles are freshly owned by this invocation.
    let thread = unsafe { OwnedHandle::from_raw_handle(proc.hThread) };
    drop(thread);
    let process = Process(unsafe { OwnedHandle::from_raw_handle(proc.hProcess) });
    Ok(Hosted {
        output,
        input: writer,
        console,
        process,
    })
}

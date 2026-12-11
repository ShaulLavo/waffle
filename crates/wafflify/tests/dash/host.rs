//! The W1 child-first dash model. Only builtins run. A pipe writer finishes
//! before its reader starts, so neither a filesystem nor a scheduler is needed.
use super::{Output, instrument::FORK_HOST, oracle};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};
use wafflify::{abi, interrupt};
use wasmtime::{Caller, Extern, ExternType, InstancePre, Module, Val};

const WASI: &str = "wasi_snapshot_preview1";
const FS: &str = "runtime_fs";
const OK: i32 = 0;
const BADF: i32 = 8;
const CHILD: i32 = 12;
const EXACT: i32 = 2;
const CRITICAL_ENTER: i32 = 6;
const SIGNAL: &str = "signal";
const SIGNAL_MASK: &str = "signal_mask";
const FDSTAT_GET: &str = "fd_fdstat_get";
const PROC_EXIT: &str = "proc_exit";
const SET_CLOEXEC: i32 = 1;
const P_ALL: i32 = 0;
const CLD_EXITED: i32 = 1;
const SIGCHLD: i32 = 17;
const FIRST_PID: i32 = 100;
const ROOT_PATH: &[u8] = b"/";
const STDIN: i32 = 0;
const STDOUT: i32 = 1;
const STDERR: i32 = 2;
const FDSTAT_BYTES: usize = 24;
const WORD: usize = size_of::<i32>();

fn cwd(memory: &mut [u8], address: i32, capacity: i32) -> i32 {
    let start = address as usize;
    if capacity >= ROOT_PATH.len() as i32 {
        memory[start..start + ROOT_PATH.len()].copy_from_slice(ROOT_PATH);
    }
    ROOT_PATH.len() as i32
}

fn put(memory: &mut [u8], address: usize, value: i32) {
    memory[address..address + WORD].copy_from_slice(&value.to_le_bytes());
}

fn word(memory: &[u8], address: usize) -> usize {
    u32::from_le_bytes(memory[address..address + WORD].try_into().unwrap()) as usize
}

#[derive(Clone, Copy)]
enum Fd {
    Input,
    Out,
    Err,
    Reader(usize),
    Writer(usize),
}

#[derive(Default)]
pub struct Process {
    pid: i32,
    parent: i32,
    fds: BTreeMap<i32, Fd>,
    children: BTreeMap<i32, i32>,
    resume: Option<i32>,
}

impl Process {
    fn bind(&mut self, from: i32, fd: Fd) -> i32 {
        let free = (from..).find(|n| !self.fds.contains_key(n)).unwrap();
        self.fds.insert(free, fd);
        free
    }

    fn duplicate(&mut self, from: i32, target: i32, flags: i32) -> i32 {
        let Some(&fd) = self.fds.get(&from) else {
            return -BADF;
        };
        if flags & EXACT == 0 {
            return self.bind(target, fd);
        }
        self.fds.insert(target, fd);
        target
    }

    fn wait(&mut self, memory: &mut [u8], out: usize) -> i32 {
        let Some((pid, status)) = self.children.pop_first() else {
            return -CHILD;
        };
        for (index, field) in [pid, CLD_EXITED, status, 0, SIGCHLD]
            .into_iter()
            .enumerate()
        {
            put(memory, out + index * WORD, field);
        }
        OK
    }
}

#[derive(Default)]
pub struct Host {
    args: Vec<u8>,
    process: Process,
    pipes: Vec<VecDeque<u8>>,
    pub output: Output,
    pub trace: Vec<String>,
    children: i32,
    reserved: bool,
    pub forking: bool,
    pub exit: Option<i32>,
}

impl Host {
    pub fn new(script: &str) -> Self {
        let mut host = Self {
            args: format!("dash\0-c\0{script}\0").into_bytes(),
            ..Self::default()
        };
        host.process.pid = FIRST_PID;
        host.process.fds =
            BTreeMap::from([(STDIN, Fd::Input), (STDOUT, Fd::Out), (STDERR, Fd::Err)]);
        host
    }

    pub fn fork(&mut self) -> Process {
        self.forking = false;
        self.children += 1;
        assert!(self.children <= oracle::MAX_FORKS as i32, "runaway fork");
        let pid = FIRST_PID + self.children;
        let child = Process {
            pid,
            parent: self.process.pid,
            fds: self.process.fds.clone(),
            resume: Some(0),
            ..Process::default()
        };
        self.process.resume = Some(pid);
        std::mem::replace(&mut self.process, child)
    }

    pub fn reap(&mut self, mut parent: Process, status: i32) {
        parent.children.insert(self.process.pid, status);
        self.process = parent;
    }

    fn pipe(&mut self, memory: &mut [u8], out: usize) {
        let id = self.pipes.len();
        self.pipes.push(VecDeque::new());
        put(memory, out, self.process.bind(STDIN, Fd::Reader(id)));
        put(memory, out + WORD, self.process.bind(STDIN, Fd::Writer(id)));
    }

    fn transfer(&mut self, fd: Fd, bytes: &mut [u8], write: bool) -> usize {
        match (fd, write) {
            (Fd::Input, false) => return 0,
            (Fd::Reader(id), false) => {
                let pipe = &mut self.pipes[id];
                let n = bytes.len().min(pipe.len());
                bytes[..n].copy_from_slice(&pipe.make_contiguous()[..n]);
                pipe.drain(..n);
                return n;
            }
            (Fd::Writer(id), true) => self.pipes[id].extend(bytes.iter().copied()),
            (Fd::Out, true) => self.output.stdout.extend_from_slice(bytes),
            (Fd::Err, true) => self.output.stderr.extend_from_slice(bytes),
            _ => panic!("wrong descriptor direction"),
        }
        bytes.len()
    }

    fn io(&mut self, memory: &mut [u8], args: [i32; 4], write: bool) -> i32 {
        let [fd, iovs, count, out] = args;
        let Some(&binding) = self.process.fds.get(&fd) else {
            return BADF;
        };
        let mut total = 0;
        for index in 0..count {
            let base = iovs as usize + index as usize * 2 * WORD;
            let start = word(memory, base);
            let size = word(memory, base + WORD);
            let n = self.transfer(binding, &mut memory[start..start + size], write);
            total += n;
            if n < size {
                break;
            }
        }
        put(memory, out as usize, total as i32);
        OK
    }

    fn write_args(&self, memory: &mut [u8], argv: usize, buffer: usize) {
        let mut offset = buffer;
        for (i, arg) in self.args.split_inclusive(|&c| c == 0).enumerate() {
            put(memory, argv + i * WORD, offset as i32);
            offset += arg.len();
        }
        memory[buffer..offset].copy_from_slice(&self.args);
    }

    fn wasi(&mut self, name: &str, memory: &mut [u8], args: [i32; 4]) -> i32 {
        let [a, b, ..] = args.map(|v| v as usize);
        match name {
            "args_sizes_get" => {
                put(
                    memory,
                    a,
                    self.args.iter().filter(|&&c| c == 0).count() as i32,
                );
                put(memory, b, self.args.len() as i32);
            }
            "args_get" => self.write_args(memory, a, b),
            "environ_sizes_get" => {
                put(memory, a, 0);
                put(memory, b, 0);
            }
            "environ_get" => {}
            // The process-clock constructor samples time once. No row observes elapsed time.
            "clock_time_get" => memory[args[2] as usize..][..size_of::<u64>()].fill(0),
            // No directories are preopened. Libc probes ordinary descriptors too,
            // stopping on the first absent fd. Pipes report FILETYPE_UNKNOWN.
            "fd_prestat_get" => return BADF,
            FDSTAT_GET if !self.process.fds.contains_key(&args[0]) => return BADF,
            FDSTAT_GET => memory[b..b + FDSTAT_BYTES].fill(0),
            "fd_close" => return self.process.fds.remove(&args[0]).map_or(BADF, |_| OK),
            "fd_write" => return self.io(memory, args, true),
            "fd_read" => return self.io(memory, args, false),
            PROC_EXIT => self.exit = Some(args[0]),
            _ => panic!("unhandled {WASI}.{name} {args:?}"),
        }
        OK
    }

    fn syscall(&mut self, module: &str, name: &str, memory: &mut [u8], args: [i32; 4]) -> i32 {
        self.trace
            .push(format!("{} {module}.{name}", self.process.pid));
        let [a, b, c, d] = args;
        match (module, name) {
            (WASI, _) => return self.wasi(name, memory, args),
            (FORK_HOST, abi::FORK_RESERVE_IMPORT) => self.reserved = true,
            (FORK_HOST, abi::FORK_RESUME_IMPORT) => {
                return self.process.resume.take().expect("fork result");
            }
            (abi::HOST_MODULE, SIGNAL) if self.reserved => {
                assert_eq!((a, b), (0, CRITICAL_ENTER));
                self.reserved = false;
                self.forking = true;
            }
            // No signals are pending. The scripts use EXIT traps, which dash runs itself.
            (abi::HOST_MODULE, SIGNAL_MASK) if c != 0 => {
                memory[c as usize..][..size_of::<u64>()].fill(0);
            }
            (abi::HOST_MODULE, SIGNAL | SIGNAL_MASK) => {}
            (abi::HOST_MODULE, "fd_cloexec") => {
                assert_eq!(b, SET_CLOEXEC);
                assert!(self.process.fds.contains_key(&a));
            }
            (abi::HOST_MODULE, "cwd") => return cwd(memory, a, b),
            (abi::HOST_MODULE, "parent_process_id") => return self.process.parent,
            (abi::HOST_MODULE, "process_id") => return self.process.pid,
            (abi::HOST_MODULE, "pipe2") => self.pipe(memory, a as usize),
            (abi::HOST_MODULE, "fd_dup") => return self.process.duplicate(a, b, c),
            (abi::HOST_MODULE, "waitid") => {
                assert_eq!(a, P_ALL);
                return self.process.wait(memory, d as usize);
            }
            (FS, "getcwd") => {
                let length = cwd(memory, a, b);
                put(memory, c as usize, length);
            }
            _ => panic!("unhandled {module}.{name} {args:?}"),
        }
        OK
    }
}

fn dispatch(
    mut caller: Caller<'_, oracle::Host>,
    state: &Mutex<Host>,
    key: &(String, String),
    params: &[Val],
    results: &mut [Val],
) -> wasmtime::Result<()> {
    let memory = caller
        .get_export(oracle::MEMORY_EXPORT)
        .and_then(Extern::into_memory)
        .unwrap();
    let mut host = state.lock().unwrap();
    // The only i64 argument used by these rows is the ignored clock precision.
    let args = std::array::from_fn(|i| params.get(i).and_then(Val::i32).unwrap_or_default());
    let rc = host.syscall(&key.0, &key.1, memory.data_mut(&mut caller), args);
    if host.exit.is_some() {
        return Err(wasmtime::Error::msg(PROC_EXIT));
    }
    results[0] = Val::I32(rc);
    Ok(())
}

pub fn link(module: &Module, host: &Arc<Mutex<Host>>) -> InstancePre<oracle::Host> {
    let mut linker = oracle::linker(module.engine());
    let mut defined = BTreeSet::new();
    for import in module.imports() {
        let (namespace, name) = (import.module(), import.name());
        if (namespace, name) == (interrupt::HOST_MODULE, interrupt::FATAL_IMPORT) {
            continue;
        }
        if !defined.insert((namespace, name)) {
            continue;
        }
        assert_ne!(namespace, abi::INTRINSIC_MODULE);
        let ExternType::Func(ty) = import.ty() else {
            panic!("expected function")
        };
        let state = host.clone();
        let key = (namespace.to_owned(), name.to_owned());
        linker
            .func_new(namespace, name, ty, move |caller, params, results| {
                dispatch(caller, &state, &key, params, results)
            })
            .unwrap();
    }
    linker.instantiate_pre(module).unwrap()
}

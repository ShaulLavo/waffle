//! Compare the actual binding used by this no_std command with the installed C headers.
//! The upstream ctest runner needs std and cannot run at this stage of the port.
mod declarations;

use std::env;
use std::fmt::Write;
use std::fs;
use std::path::PathBuf;
use syn::{File, ForeignItem, Item, ItemStruct, Visibility};

#[derive(Default)]
struct Oracle {
    c: String,
    rust: String,
    prototypes: String,
    count: usize,
}

impl Oracle {
    fn compare(&mut self, c: &str, rust: &str) {
        writeln!(self.c, "    {{ \"{c}\", (uintptr_t)({c}) }},").unwrap();
        writeln!(self.rust, "    check({}, ({rust}) as u32);", self.count).unwrap();
        self.count += 1;
    }

    fn layout(&mut self, name: &str, scalar: bool) {
        let c = declarations::c_name(name);
        self.compare(
            &format!("sizeof({c})"),
            &format!("size_of::<libc::{name}>()"),
        );
        self.compare(
            &format!("_Alignof({c})"),
            &format!("align_of::<libc::{name}>()"),
        );
        if scalar && !matches!(name, "pthread_t" | "sighandler_t") {
            self.compare(
                &format!("({c})-1 < ({c})1"),
                &format!("libc::{name}::MIN != 0"),
            );
        }
    }

    fn record(&mut self, item: ItemStruct) {
        let name = item.ident.to_string();
        self.layout(&name, false);
        let c = declarations::c_name(&name);
        for field in item.fields {
            if !matches!(field.vis, Visibility::Public(_)) {
                continue;
            }
            let member = field.ident.unwrap();
            self.compare(
                &format!("offsetof({c}, {member})"),
                &format!("core::mem::offset_of!(libc::{name}, {member})"),
            );
            // The handler union uses the same bits for an address and for the sentinels.
            let c_member = if member == "sa_sigaction" {
                "sa_handler".to_string()
            } else {
                member.to_string()
            };
            let ty = declarations::c_type(&field.ty);
            writeln!(self.prototypes, "CHECK_TYPE((({c} *)0)->{c_member}, {ty});").unwrap();
        }
    }

    fn symbol(&mut self, item: ForeignItem) {
        match item {
            ForeignItem::Fn(item) => {
                let name = &item.sig.ident;
                let ty = declarations::prototype(&item.sig);
                writeln!(self.prototypes, "CHECK_TYPE(&{name}, {ty});").unwrap();
                self.compare(&format!("&{name}"), &format!("libc::{name} as *const ()"));
            }
            ForeignItem::Static(item) if matches!(item.vis, Visibility::Public(_)) => {
                let name = item.ident;
                let ty = declarations::c_type(&item.ty);
                writeln!(self.prototypes, "CHECK_TYPE({name}, {ty});").unwrap();
                self.compare(&format!("&{name}"), &format!("&raw mut libc::{name}"));
            }
            ForeignItem::Static(_) => {}
            _ => panic!("unhandled foreign declaration"),
        }
    }

    fn collect(&mut self, file: File) {
        for item in file.items {
            self.item(item);
        }
    }

    fn item(&mut self, item: Item) {
        match item {
            Item::Type(alias) => self.layout(&alias.ident.to_string(), true),
            Item::Struct(record) => self.record(record),
            Item::Macro(item) => self.expand(item.mac),
            Item::ForeignMod(block) => self.symbols(block),
            Item::Const(c) if matches!(c.vis, Visibility::Public(_)) => {
                self.compare(&c.ident.to_string(), &format!("libc::{}", c.ident));
            }
            Item::Static(clock)
                if clock.ident == "CLOCK_REALTIME" || clock.ident == "CLOCK_MONOTONIC" => {}
            Item::Use(_) | Item::Impl(_) | Item::Mod(_) | Item::Const(_) => {}
            _ => panic!("unhandled binding item"),
        }
    }

    fn symbols(&mut self, block: syn::ItemForeignMod) {
        for symbol in block.items {
            self.symbol(symbol);
        }
    }

    fn expand(&mut self, mac: syn::Macro) {
        match mac.path.get_ident().unwrap().to_string().as_str() {
            "s" | "s_paren" | "s_no_extra_traits" => self.collect(syn::parse2(mac.tokens).unwrap()),
            // Opaque DIR has no sizeof. Function-like macros are exercised by the guest.
            "extern_ty" | "f" | "safe_f" => {}
            name => panic!("unhandled binding macro {name}"),
        }
    }
}

fn main() {
    assert_eq!(env::var("CARGO_CFG_TARGET_OS").unwrap(), "waffle");
    println!("cargo:rerun-if-env-changed=WAFFLE_LIBC_SOURCE");
    let root = PathBuf::from(env::var_os("WAFFLE_LIBC_SOURCE").unwrap()).join("src/new");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let mut oracle = Oracle::default();
    for ty in [
        "c_char",
        "c_schar",
        "c_uchar",
        "c_short",
        "c_ushort",
        "c_int",
        "c_uint",
        "c_long",
        "c_ulong",
        "c_longlong",
        "c_ulonglong",
    ] {
        oracle.layout(ty, true);
    }
    for file in [
        "common/posix/unistd.rs",
        "common/wasi_libc.rs",
        "common/wasi_socket.rs",
        "waffle/mod.rs",
        "waffle/net.rs",
        "waffle/process.rs",
        "waffle/spawn.rs",
        "waffle/terminal.rs",
    ] {
        let path = root.join(file);
        println!("cargo:rerun-if-changed={}", path.display());
        oracle.collect(syn::parse_file(&fs::read_to_string(path).unwrap()).unwrap());
    }
    fs::write(out.join("facts.rs"), format!("{{\n{}}}\n", oracle.rust)).unwrap();
    fs::write(
        out.join("facts.h"),
        format!(
            "{}\nstatic const struct fact facts[] = {{\n{}}};\n",
            oracle.prototypes, oracle.c
        ),
    )
    .unwrap();
    println!("cargo:rerun-if-changed=oracle.c");
    let features = env::var("CARGO_CFG_TARGET_FEATURE").unwrap();
    let mut cc = cc::Build::new();
    if features.split(',').any(|f| f == "atomics") {
        cc.define("RUST_ATOMICS", None);
    }
    cc.include(out)
        .file("oracle.c")
        .flag("-fno-builtin")
        .warnings_into_errors(true)
        .compile("oracle");
}

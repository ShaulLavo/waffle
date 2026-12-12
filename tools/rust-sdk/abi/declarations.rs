use syn::{FnArg, GenericArgument, PathArguments, ReturnType, Signature, Type};

pub fn c_name(name: &str) -> String {
    match name {
        "c_char" => "char",
        "c_schar" => "signed char",
        "c_uchar" => "unsigned char",
        "c_short" => "short",
        "c_ushort" => "unsigned short",
        "c_int" => "int",
        "c_uint" => "unsigned",
        "c_long" => "long",
        "c_ulong" => "unsigned long",
        "c_longlong" => "long long",
        "c_ulonglong" => "unsigned long long",
        "c_void" => "void",
        "DIR" | "fd_set" => name,
        _ if name.ends_with("_t") => name,
        _ => return format!("struct {name}"),
    }
    .to_string()
}

fn callback(args: &PathArguments) -> String {
    let PathArguments::AngleBracketed(args) = args else {
        panic!("expected Option<T>")
    };
    let GenericArgument::Type(Type::BareFn(f)) = &args.args[0] else {
        panic!("expected callback")
    };
    function(
        &f.output,
        f.inputs.iter().map(|arg| c_type(&arg.ty)).collect(),
    )
}

fn named(path: &syn::TypePath) -> String {
    let segment = path.path.segments.last().unwrap();
    if segment.ident == "Option" {
        return callback(&segment.arguments);
    }
    c_name(&segment.ident.to_string())
}

fn array_type(array: &syn::TypeArray) -> String {
    if let syn::Expr::Path(path) = &array.len {
        let name = path.path.get_ident().expect("expected a C array bound");
        return format!("{}[{name}]", c_type(&array.elem));
    }
    let syn::Expr::Lit(len) = &array.len else {
        panic!("expected array length")
    };
    let syn::Lit::Int(len) = &len.lit else {
        panic!("expected integer")
    };
    let count = if len.base10_digits() == "0" {
        ""
    } else {
        len.base10_digits()
    };
    format!("{}[{count}]", c_type(&array.elem))
}

pub fn c_type(ty: &Type) -> String {
    match ty {
        Type::Path(path) => named(path),
        Type::Ptr(ptr) if ptr.const_token.is_some() => format!("{} const *", c_type(&ptr.elem)),
        Type::Ptr(ptr) => format!("{} *", c_type(&ptr.elem)),
        Type::Array(array) => array_type(array),
        Type::BareFn(f) => function(&f.output, f.inputs.iter().map(|a| c_type(&a.ty)).collect()),
        Type::Never(_) => "void".into(),
        _ => panic!("unhandled ABI type"),
    }
}

fn function(output: &ReturnType, args: Vec<String>) -> String {
    let result = match output {
        ReturnType::Default => "void".into(),
        ReturnType::Type(_, ty) => c_type(ty),
    };
    let args = if args.is_empty() {
        "void".into()
    } else {
        args.join(", ")
    };
    format!("{result} (*)({args})")
}

pub fn prototype(sig: &Signature) -> String {
    let mut args = Vec::new();
    for input in &sig.inputs {
        let FnArg::Typed(arg) = input else {
            panic!("unexpected receiver")
        };
        args.push(c_type(&arg.ty));
    }
    if sig.variadic.is_some() {
        args.push("...".into());
    }
    // Rust libc accepts immutable strings for execvp. C preserves its POSIX spelling.
    if sig.ident == "execvp" {
        assert_eq!(args[1], "char const * const *");
        args[1] = "char * const *".into();
    }
    function(&sig.output, args)
}

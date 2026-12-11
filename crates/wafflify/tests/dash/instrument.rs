//! Insert the test-only suspension at libc's last call before each host effect.
//! Arguments stay on the operand stack, so the transform has to preserve them.
use std::convert::Infallible;
use wafflify::{abi, runtime::PAGE_BYTES};
use wasm_encoder::reencode::{Error, Reencode, utils};
use wasm_encoder::{CodeSection, ExportSection, ImportSection, Instruction, Module};
use wasmparser::{Export, FunctionBody, ImportSectionReader, Parser, TypeRef};

pub const FORK_HOST: &str = "test_fork";
const ARENA: &str = "__waffle_fork_arena";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Capture {
    #[default]
    Fork,
    EverySyscall,
}

#[derive(Default)]
struct Syscalls {
    capture: Capture,
    imports: u32,
    suspend: Option<u32>,
    resume: Option<u32>,
    arena: Option<u32>,
}

impl Reencode for Syscalls {
    type Error = Infallible;

    fn parse_import_section(
        &mut self,
        imports: &mut ImportSection,
        section: ImportSectionReader<'_>,
    ) -> Result<(), Error<Self::Error>> {
        for import in section.into_imports() {
            let mut import = import?;
            assert!(matches!(import.ty, TypeRef::Func(_)));
            match (import.module, import.name) {
                (abi::INTRINSIC_MODULE, abi::SUSPEND_IMPORT) => self.suspend = Some(self.imports),
                (abi::HOST_MODULE, abi::FORK_RESERVE_IMPORT) => import.module = FORK_HOST,
                (abi::HOST_MODULE, abi::FORK_RESUME_IMPORT) => {
                    self.resume = Some(self.imports);
                    import.module = FORK_HOST;
                }
                _ => {}
            }
            self.imports += 1;
            self.parse_import(imports, import)?;
        }
        Ok(())
    }

    fn parse_export(
        &mut self,
        exports: &mut ExportSection,
        export: Export<'_>,
    ) -> Result<(), Error<Self::Error>> {
        if export.name == ARENA {
            self.arena = Some(export.index);
        }
        utils::parse_export(self, exports, export)
    }

    fn parse_function_body(
        &mut self,
        code: &mut CodeSection,
        body: FunctionBody<'_>,
    ) -> Result<(), Error<Self::Error>> {
        if self.capture == Capture::Fork {
            return utils::parse_function_body(self, code, body);
        }
        let mut function = self.new_function_with_parsed_locals(&body)?;
        let mut reader = body.get_operators_reader()?;
        while !reader.eof() {
            let op = self.parse_instruction(&mut reader)?;
            if let Instruction::Call(index) = op
                && index < self.imports
                && Some(index) != self.suspend
                && Some(index) != self.resume
            {
                let mut emit = function.instructions();
                emit.global_get(self.arena.expect(ARENA));
                emit.i32_const(PAGE_BYTES as i32);
                emit.call(self.suspend.expect(abi::SUSPEND_IMPORT));
                emit.drop();
            }
            function.instruction(&op);
        }
        code.function(&function);
        Ok(())
    }
}

pub fn fixture(input: &[u8], capture: Capture) -> Vec<u8> {
    let mut module = Module::new();
    let mut sites = Syscalls {
        capture,
        ..Syscalls::default()
    };
    sites
        .parse_core_module(&mut module, Parser::new(0), input)
        .expect("instrument dash");
    assert!(sites.resume.is_some(), "link waffle-continuation-fork.o");
    module.finish()
}

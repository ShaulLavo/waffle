//! The types the TypeScript rewriter reads, checked where it reads them and by their encoding.
//!
//! With exceptions enabled, wasmparser also validates the bottom types (`nullexnref`, `noexn`)
//! and non-nullable references (`(ref exn)`), and it reads a nullable reference written in the
//! long form (`0x63 0x70`) as its shorthand. The rewriter refuses all of them: it reads a value
//! type as one byte from a fixed list. These checks hold the pass to that list, with the
//! rewriter's wording, at the places the rewriter checks, so a module with more than one problem
//! is refused for the same one.

use super::InterruptError;
use wasmparser::{AbstractHeapType, BinaryReader, BlockType, HeapType, ValType};

/// One-byte value types: i32, i64, f32, f64, v128, then the nullable funcref, externref and
/// exnref.
const VALUE_TYPES: [u8; 8] = [0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f, 0x69];
/// One-byte reference types: the nullable funcref, externref and exnref.
const REFERENCE_TYPES: [u8; 3] = [0x70, 0x6f, 0x69];

const VALUE_TYPE: &str = "unsupported value type (GC or typed reference)";
const REFERENCE_TYPE: &str = "unsupported typed reference or GC heap type";
const BLOCK_TYPE: &str = "unsupported block type (GC or typed reference)";

/// The next byte, without moving `reader`.
fn peek(reader: &BinaryReader<'_>) -> Result<u8, InterruptError> {
    Ok(reader.clone().read_u8()?)
}

/// Reads a value type: a parameter, result, local, global or typed `select` type.
pub(super) fn value_type(reader: &mut BinaryReader<'_>) -> Result<ValType, InterruptError> {
    if !VALUE_TYPES.contains(&peek(reader)?) {
        return Err(InterruptError::new(VALUE_TYPE));
    }
    Ok(reader.read()?)
}

/// Checks the reference type `reader` is at: a table's, or an element segment's.
pub(super) fn reference_type(reader: &BinaryReader<'_>) -> Result<(), InterruptError> {
    if !REFERENCE_TYPES.contains(&peek(reader)?) {
        return Err(InterruptError::new(REFERENCE_TYPE));
    }
    Ok(())
}

/// Checks a block type, given the byte it starts with: a type index, the empty type or a
/// one-byte value type.
pub(super) fn block_type(ty: BlockType, first: u8) -> Result<(), InterruptError> {
    match ty {
        BlockType::Type(ValType::Ref(_)) if !REFERENCE_TYPES.contains(&first) => {
            Err(InterruptError::new(BLOCK_TYPE))
        }
        _ => Ok(()),
    }
}

/// Checks `ref.null`'s heap type: func, extern or exn.
pub(super) fn heap_type(ty: HeapType) -> Result<(), InterruptError> {
    match ty {
        HeapType::Abstract {
            shared: false,
            ty: AbstractHeapType::Func | AbstractHeapType::Extern | AbstractHeapType::Exn,
        } => Ok(()),
        _ => Err(InterruptError::new(REFERENCE_TYPE)),
    }
}

/// Checks a typed `select`'s types, from the byte after its opcode.
pub(super) fn select_types(mut reader: BinaryReader<'_>) -> Result<(), InterruptError> {
    let count = reader.read_var_u32()?;
    for _ in 0..count {
        value_type(&mut reader)?;
    }
    Ok(())
}

/// Checks a function body's local declarations.
pub(super) fn locals(mut reader: BinaryReader<'_>) -> Result<(), InterruptError> {
    let groups = reader.read_var_u32()?;
    for _ in 0..groups {
        reader.read_var_u32()?;
        value_type(&mut reader)?;
    }
    Ok(())
}

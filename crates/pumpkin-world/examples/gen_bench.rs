//! Spike: time full chunk generation (one thread), for comparing native and WebAssembly builds.
use pumpkin_data::BlockStateId;
use pumpkin_data::dimension::Dimension;
use pumpkin_util::world_seed::Seed;
use pumpkin_world::chunk_system::{StagedChunkEnum, generate_single_chunk};
use pumpkin_world::generation::get_world_gen;
use pumpkin_world::world::WorldPortalExt;
use std::hint::black_box;
use std::time::Instant;

struct BlockRegistry;
impl WorldPortalExt for BlockRegistry {
    fn can_place_at(&self, _: &pumpkin_data::Block, _: &pumpkin_data::BlockState, _: &dyn pumpkin_world::world::BlockAccessor, _: &pumpkin_util::math::position::BlockPos) -> bool {
        true
    }
    fn mirror(&self, block: &pumpkin_data::Block, state_id: BlockStateId, mirror: pumpkin_data::Mirror) -> &'static pumpkin_data::BlockState {
        block.mirror(state_id, mirror)
    }
    fn rotate(&self, block: &pumpkin_data::Block, state_id: BlockStateId, rotation: pumpkin_data::Rotation) -> &'static pumpkin_data::BlockState {
        block.rotate(state_id, rotation)
    }
    fn spawn_mobs_for_chunk_generation(&self, _: &mut dyn pumpkin_world::generation::proto_chunk::GenerationCache, _: &'static pumpkin_data::chunk::Biome, _: i32, _: i32) {}
}

fn main() {
    let t = Instant::now();
    let world_gen = *get_world_gen(Seed(42), Dimension::OVERWORLD, false, Vec::new(), String::new());
    println!("world generator ready in {} ms", t.elapsed().as_millis());
    let registry = BlockRegistry;
    // Warm-up chunk (first-use costs), then 16 chunks in a 4x4 square far away.
    let t = Instant::now();
    black_box(generate_single_chunk(&world_gen, &registry, 0, 0, StagedChunkEnum::Full));
    println!("first chunk: {} ms", t.elapsed().as_millis());
    let t = Instant::now();
    for x in 400..404 {
        for z in 400..404 {
            black_box(generate_single_chunk(&world_gen, &registry, x, z, StagedChunkEnum::Full));
        }
    }
    let ms = t.elapsed().as_millis();
    println!("16 chunks: {} ms ({} ms per chunk)", ms, ms / 16);
}

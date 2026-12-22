//! NetMC: reads pump chunks saved by 26.3, whose block, biome and tick ids are raw registry
//! numbers of that version. Taken from upstream's converter (#4907, reverted in #4965), 26.3 only.

use std::sync::OnceLock;

use pumpkin_data::{Block, biome::Biome, fluid::Fluid};
use serde::Deserialize;

use crate::generation::structure::template::{BlockStateResolver, PaletteEntry};

#[derive(Deserialize)]
#[serde(untagged)]
enum LegacyBlock {
    Plain(String),
    WithProperties(String, Vec<(String, Vec<String>)>),
}

#[derive(Deserialize)]
struct LegacyRegistries {
    blocks: Vec<LegacyBlock>,
    biomes: Vec<String>,
    fluids: Vec<String>,
}

/// Old raw id → current id. Unknown ids become air (blocks, states, fluids) or biome 0.
pub struct LegacyRemap {
    block_states: Box<[u16]>,
    blocks: Box<[u16]>,
    biomes: Box<[u8]>,
    fluids: Box<[u16]>,
}

impl LegacyRemap {
    #[expect(clippy::expect_used)]
    fn from_json(json: &str) -> Self {
        let registries: LegacyRegistries =
            serde_json::from_str(json).expect("legacy registry asset is valid");

        let mut block_states = Vec::new();
        let mut blocks = Vec::with_capacity(registries.blocks.len());
        for block in &registries.blocks {
            let (name, properties) = match block {
                LegacyBlock::Plain(name) => (name, &[][..]),
                LegacyBlock::WithProperties(name, properties) => (name, &properties[..]),
            };
            let current = Block::from_name(name).unwrap_or(&Block::AIR);
            blocks.push(current.id.as_u16());

            // States are numbered with the last property changing fastest, like vanilla.
            let state_count: usize = properties.iter().map(|(_, values)| values.len()).product();
            for index in 0..state_count {
                let mut remaining = index;
                let mut parts = Vec::with_capacity(properties.len());
                for (key, values) in properties.iter().rev() {
                    parts.push(format!("{key}={}", values[remaining % values.len()]));
                    remaining /= values.len();
                }
                parts.reverse();
                let entry = if parts.is_empty() {
                    PaletteEntry::new(name.clone())
                } else {
                    PaletteEntry::from_string(&format!("{name}[{}]", parts.join(",")))
                };
                let state = BlockStateResolver::resolve_simple(&entry)
                    .map_or(current.default_state.id, |state| state.id);
                block_states.push(state.as_u16());
            }
        }

        let biomes = registries
            .biomes
            .iter()
            .map(|name| Biome::from_name(name).map_or(0, |biome| biome.id))
            .collect();
        let fluids = registries
            .fluids
            .iter()
            .map(|name| {
                Fluid::from_registry_key(name.trim_start_matches("flowing_"))
                    .map_or(0, |fluid| fluid.id)
            })
            .collect();

        Self {
            block_states: block_states.into_boxed_slice(),
            blocks: blocks.into_boxed_slice(),
            biomes,
            fluids,
        }
    }

    #[must_use]
    pub fn block_state(&self, id: u16) -> u16 {
        self.block_states.get(id as usize).copied().unwrap_or(0)
    }

    #[must_use]
    pub fn block(&self, id: u16) -> u16 {
        self.blocks.get(id as usize).copied().unwrap_or(0)
    }

    #[must_use]
    pub fn biome(&self, id: u8) -> u8 {
        self.biomes.get(id as usize).copied().unwrap_or(0)
    }

    #[must_use]
    pub fn fluid(&self, id: u16) -> u16 {
        self.fluids.get(id as usize).copied().unwrap_or(0)
    }
}

const LEGACY_26_3: (i32, &str) = (5023, include_str!("../../../../../assets/legacy/5023.json"));
static REMAP_26_3: OnceLock<LegacyRemap> = OnceLock::new();

/// The remap for chunks saved at `data_version`, if this server knows that version.
#[must_use]
pub fn remap_for(data_version: i32) -> Option<&'static LegacyRemap> {
    (data_version == LEGACY_26_3.0).then(|| REMAP_26_3.get_or_init(|| LegacyRemap::from_json(LEGACY_26_3.1)))
}

#[cfg(test)]
mod tests {
    use pumpkin_data::block_properties::JukeboxLikeProperties;

    use super::*;

    #[test]
    fn remaps_26_3_registries() {
        let remap = remap_for(5023).expect("26.3 remap");

        assert_eq!(remap.block_state(1), Block::STONE.default_state.id.as_u16());
        assert_eq!(remap.block(1), Block::STONE.id.as_u16());
        assert_eq!(remap.block_state(8599), Block::CACTUS.default_state.id.as_u16());

        let jukebox = JukeboxLikeProperties::from_state_id(pumpkin_data::BlockStateId::new_or_air(
            remap.block_state(8633),
        ));
        assert!(jukebox.has_record);
        assert!(!jukebox.playlist_mode);

        assert_eq!(remap.biome(27), Biome::ICE_SPIKES.id);
        assert_eq!(remap.fluid(1), Fluid::WATER.id);
        assert_eq!(remap.fluid(2), Fluid::WATER.id);
        assert_eq!(remap.fluid(4), Fluid::LAVA.id);
        assert!(remap_for(5141).is_none());
    }
}

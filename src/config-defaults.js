import { readContainerFileFromArchive } from './docker.js';
import { stripAllSecrets, supportedConfigFiles } from './config-templates.js';

export const EXAMPLE_CONFIG_PATHS = Object.freeze({
  'server-settings.json': '/opt/factorio/data/server-settings.example.json',
  'map-gen-settings.json': '/opt/factorio/data/map-gen-settings.example.json',
  'map-settings.json': '/opt/factorio/data/map-settings.example.json',
});

export const SPACE_AGE_AUTOPLACE_CONTROLS = Object.freeze([
  { key: 'calcite', label: 'Calcite', planet: 'Vulcanus' },
  { key: 'tungsten_ore', label: 'Tungsten ore', planet: 'Vulcanus' },
  { key: 'vulcanus_volcanism', label: 'Vulcanus volcanism', planet: 'Vulcanus' },
  { key: 'scrap', label: 'Scrap', planet: 'Fulgora' },
  { key: 'fulgora_islands', label: 'Fulgora islands', planet: 'Fulgora' },
  { key: 'fulgora_cliff', label: 'Fulgora cliffs', planet: 'Fulgora' },
  { key: 'gleba_water', label: 'Gleba water', planet: 'Gleba' },
  { key: 'gleba_plants', label: 'Gleba plants', planet: 'Gleba' },
  { key: 'gleba_enemy_base', label: 'Gleba enemy bases', planet: 'Gleba' },
  { key: 'gleba_stone', label: 'Gleba stone', planet: 'Gleba' },
  { key: 'gleba_cliff', label: 'Gleba cliffs', planet: 'Gleba' },
  { key: 'aquilo_crude_oil', label: 'Aquilo crude oil', planet: 'Aquilo' },
  { key: 'lithium_brine', label: 'Lithium brine', planet: 'Aquilo' },
  { key: 'fluorine_vent', label: 'Fluorine vent', planet: 'Aquilo' },
]);

const FALLBACK_DEFAULTS = Object.freeze({
  'server-settings.json': {
    defaults: {
      name: 'Name of the game as it will appear in the game server browser',
      description: 'Description of the game that will appear in the listing',
      tags: ['game', 'tags'],
      max_players: 0,
      visibility: {
        public: true,
        lan: true,
      },
      require_user_verification: true,
      max_upload_in_kilobytes_per_second: 0,
      max_upload_slots: 5,
      minimum_latency_in_ticks: 0,
      max_heartbeats_per_second: 60,
      ignore_player_limit_for_returning_players: false,
      allow_commands: 'admins-only',
      autosave_interval: 10,
      autosave_slots: 5,
      afk_autokick_interval: 0,
      auto_pause: true,
      auto_pause_when_players_connect: false,
      only_admins_can_pause_the_game: true,
      autosave_only_on_server: true,
      non_blocking_saving: false,
      minimum_segment_size: 25,
      minimum_segment_size_peer_count: 20,
      maximum_segment_size: 100,
      maximum_segment_size_peer_count: 10,
    },
    comments: {
      max_players: 'Maximum number of players allowed, 0 means infinite.',
      'visibility.public': 'Game will be published on the official Factorio matching server.',
      'visibility.lan': 'Game will be broadcast on LAN.',
      require_user_verification: 'When set to true, the server will only allow clients that have a valid Factorio.com account.',
      allow_commands: 'Possible values are, true, false and admins-only.',
      autosave_interval: 'Autosave interval in minutes.',
      autosave_slots: 'Server autosave slots, it is cycled through when the server autosaves.',
      afk_autokick_interval: 'How many minutes until someone is kicked when doing nothing, 0 for never.',
      auto_pause: 'Whether should the server be paused when no players are present.',
      non_blocking_saving: 'Highly experimental feature, enable only at your own risk of losing your saves. On UNIX systems, server will fork itself to create an autosave.',
    },
  },
  'map-gen-settings.json': {
    defaults: {
      terrain_segmentation: 1,
      water: 1,
      autoplace_controls: {
        coal: { frequency: 1, size: 1, richness: 1 },
        'copper-ore': { frequency: 1, size: 1, richness: 1 },
        'crude-oil': { frequency: 1, size: 1, richness: 1 },
        'enemy-base': { frequency: 1, size: 1, richness: 1 },
        'iron-ore': { frequency: 1, size: 1, richness: 1 },
        stone: { frequency: 1, size: 1, richness: 1 },
        'uranium-ore': { frequency: 1, size: 1, richness: 1 },
        trees: { frequency: 1, size: 1, richness: 1 },
      },
      autoplace_settings: {},
      default_enable_all_autoplace_controls: true,
      cliff_settings: {
        name: 'cliff',
        cliff_elevation_0: 10,
        cliff_elevation_interval: 40,
        richness: 1,
      },
      property_expression_names: {},
      starting_area: 1,
      peaceful_mode: false,
      no_enemies_mode: false,
      starting_points: [{ x: 0, y: 0 }],
      seed: null,
      width: 0,
      height: 0,
    },
    comments: {
      terrain_segmentation: 'The inverse of "water scale" in the map generator GUI. Lower values create larger continents.',
      water: 'Multiplier for water coverage/size. 0 disables water (except starting area), higher values add more water.',
      autoplace_controls: 'Resource and enemy generation sliders: frequency, size, and richness (usually 0 to 6, 1 is default).',
      starting_area: 'Size of the enemy-free starting area multiplier (1 is default).',
      peaceful_mode: 'Biters do not attack first unless provoked.',
      no_enemies_mode: 'Disables enemy spawning completely.',
      seed: 'Map generation seed (null or blank uses a random seed).',
      width: 'Map width in tiles (0 means infinite).',
      height: 'Map height in tiles (0 means infinite).',
    },
  },
  'map-settings.json': {
    defaults: {
      pollution: {
        enabled: true,
        diffusion_ratio: 0.02,
        min_to_diffuse: 15,
        ageing: 1,
        expected_max_per_chunk: 150,
        min_to_show_per_chunk: 50,
        min_pollution_to_damage_trees: 60,
        pollution_with_max_forest_damage: 150,
        pollution_per_tree_damage: 50,
        pollution_restored_per_tree_damage: 10,
        enemy_attack_pollution_consumption_modifier: 1,
      },
      enemy_evolution: {
        enabled: true,
        time_factor: 0.000004,
        destroy_factor: 0.002,
        pollution_factor: 0.0000009,
      },
      enemy_expansion: {
        enabled: true,
        max_expansion_distance: 7,
        friendly_base_influence_radius: 2,
        enemy_building_influence_radius: 2,
        building_coefficient: 0.1,
        other_base_coefficient: 2.0,
        neighbouring_chunk_coefficient: 0.5,
        neighbouring_base_chunk_coefficient: 0.4,
        max_colliding_tiles_coefficient: 0.9,
        settler_group_min_size: 5,
        settler_group_max_size: 20,
        min_expansion_cooldown: 14400,
        max_expansion_cooldown: 216000,
      },
      unit_group: {
        min_group_gathering_time: 3600,
        max_group_gathering_time: 36000,
        max_wait_time_for_late_members: 7200,
        max_group_radius: 30,
        min_group_radius: 5,
        max_member_speedup_when_behind: 1.4,
        max_member_slowdown_when_ahead: 0.6,
        max_group_slowdown_factor: 0.3,
        max_group_member_fallback_factor: 3,
        member_disown_distance: 10,
        tick_tolerance_when_member_arrives: 60,
        max_gathering_unit_groups: 30,
        max_unit_group_size: 200,
      },
      path_finder: {
        fwd2bwd_ratio: 5,
        goal_pressure_ratio: 2,
        use_path_cache: true,
        max_steps_worked_per_tick: 1000,
        max_work_done_per_tick: 8000,
        short_cache_size: 5,
        long_cache_size: 25,
        short_cache_min_cacheable_distance: 10,
        short_cache_min_algo_steps_to_cache: 50,
        long_cache_min_cacheable_distance: 30,
        cache_max_connect_to_cache_steps_multiplier: 100,
        cache_accept_path_start_distance_ratio: 0.2,
        cache_accept_path_end_distance_ratio: 0.15,
        negative_cache_accept_path_start_distance_ratio: 0.3,
        negative_cache_accept_path_end_distance_ratio: 0.3,
        cache_path_start_distance_rating_multiplier: 10,
        cache_path_end_distance_rating_multiplier: 20,
        stale_enemy_with_same_destination_collision_penalty: 30,
        ignore_moving_enemy_collision_distance: 5,
        enemy_with_different_destination_collision_penalty: 30,
        general_entity_collision_penalty: 10,
        general_entity_subsequent_collision_penalty: 3,
        extended_collision_penalty: 3,
        max_clients_to_accept_any_new_request: 10,
        max_clients_to_accept_short_new_request: 100,
        direct_distance_to_consider_short_request: 100,
        short_request_max_steps: 1000,
        short_request_ratio: 0.5,
        min_steps_to_check_path_find_termination: 2000,
        start_to_goal_cost_multiplier_to_terminate_path_find: 2000,
        overload_levels: [0, 100, 500],
        overload_multipliers: [2, 3, 4],
        negative_path_cache_delay_interval: 20,
      },
      max_failed_behavior_count: 3,
      difficulty_settings: {
        technology_price_multiplier: 1,
        spoil_time_modifier: 1,
      },
      asteroids: {
        spawning_rate: 1,
        max_ray_portals_expanded_per_tick: 100,
      },
    },
    comments: {
      pollution: 'Pollution spread, tree damage, and biter attack consumption settings.',
      'pollution.ageing': 'Amount of pollution dissipated per tick multiplier.',
      enemy_evolution: 'Global enemy evolution factors (time, spawner destruction, pollution).',
      enemy_expansion: 'Rules and cooldowns (in ticks, 60 ticks = 1 second) for biters founding new bases.',
      difficulty_settings: 'Research cost multiplier and Space Age spoilage rate multiplier.',
      asteroids: 'Space Age asteroid spawning and simulation tuning.',
    },
  },
});

const cache = new Map();
const MAX_CACHE_ENTRIES = 64;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function extractCommentsAndClean(node, prefix, comments) {
  if (Array.isArray(node)) {
    return node.map((item) => {
      if (isPlainObject(item) || Array.isArray(item)) {
        return extractCommentsAndClean(item, prefix, comments);
      }
      return item;
    });
  }
  if (!isPlainObject(node)) return node;

  const cleaned = {};
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('_comment')) {
      if (typeof value === 'string' && value.trim()) {
        if (key === '_comment' || key === '_comment_') {
          if (prefix && !comments[prefix]) comments[prefix] = value.trim();
        } else {
          const targetKey = key.replace(/^_comment_?/, '');
          const dotPath = prefix ? `${prefix}.${targetKey}` : targetKey;
          if (targetKey && !comments[dotPath]) {
            comments[dotPath] = value.trim();
          }
        }
      }
      continue;
    }
    const dotPath = prefix ? `${prefix}.${key}` : key;
    cleaned[key] = extractCommentsAndClean(value, dotPath, comments);
  }
  return cleaned;
}

/**
 * Parse a Factorio `*.example.json` file, extracting `_comment*` annotations into a
 * dot-path map while stripping all comment and secret keys from the default object.
 */
export function parseExampleConfigJson(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('Example configuration content must be a string.');
  }
  const parsed = JSON.parse(rawText);
  if (!isPlainObject(parsed)) {
    throw new Error('Example configuration must be a JSON object.');
  }
  const comments = {};
  const withoutComments = extractCommentsAndClean(parsed, '', comments);
  const { cleaned } = stripAllSecrets(withoutComments);
  return { defaults: cleaned, comments };
}

/** Return built-in fallback defaults and comments when container files are unavailable. */
export function getFallbackDefaults(targetFile) {
  const entry = FALLBACK_DEFAULTS[targetFile];
  if (!entry) {
    throw new Error(`Unsupported config file "${targetFile}".`);
  }
  return {
    defaults: deepClone(entry.defaults),
    comments: { ...entry.comments },
  };
}

/**
 * Read official Factorio defaults from a server's Docker container image (cached by imageId),
 * falling back cleanly to built-in Factorio defaults if the image archive is inaccessible.
 */
export async function readServerConfigDefaults({ socketPath, server, targetFile }) {
  if (!supportedConfigFiles.includes(targetFile)) {
    throw new Error(`Unsupported target config file "${targetFile}".`);
  }
  const spaceAgeControls = targetFile === 'map-gen-settings.json' ? SPACE_AGE_AUTOPLACE_CONTROLS : [];
  const cacheKey = server?.imageId ? `${server.imageId}:${targetFile}` : null;
  if (cacheKey && cache.has(cacheKey)) {
    const cached = cache.get(cacheKey);
    return {
      targetFile,
      source: 'container',
      factorioVersion: server?.version ?? null,
      imageId: server?.imageId ?? null,
      defaults: deepClone(cached.defaults),
      comments: { ...cached.comments },
      spaceAgeControls,
      warning: null,
    };
  }

  if (socketPath && server?.id && EXAMPLE_CONFIG_PATHS[targetFile]) {
    try {
      const rawText = await readContainerFileFromArchive(socketPath, server.id, EXAMPLE_CONFIG_PATHS[targetFile]);
      const parsed = parseExampleConfigJson(rawText);
      if (cacheKey) {
        if (cache.size >= MAX_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(cacheKey, parsed);
      }
      return {
        targetFile,
        source: 'container',
        factorioVersion: server.version ?? null,
        imageId: server.imageId ?? null,
        defaults: deepClone(parsed.defaults),
        comments: { ...parsed.comments },
        spaceAgeControls,
        warning: null,
      };
    } catch {
      // Fall back to built-in defaults below.
    }
  }

  const fallback = getFallbackDefaults(targetFile);
  return {
    targetFile,
    source: 'fallback',
    factorioVersion: server?.version ?? null,
    imageId: server?.imageId ?? null,
    defaults: fallback.defaults,
    comments: fallback.comments,
    spaceAgeControls,
    warning: 'Could not read example config from container; showing built-in Factorio defaults.',
  };
}

/**
 * Check whether an enabled mod name in `mod-list.json` is bundled directly inside
 * the container's `/opt/factorio/data/<modName>/info.json` directory (e.g. DLC or engine mods).
 */
export async function isContainerBundledMod({ socketPath, server, modName }) {
  if (typeof modName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(modName) || modName.includes('..')) {
    return false;
  }
  if (!socketPath || !server?.id) return false;
  const cacheKey = server.imageId ? `${server.imageId}:bundled:${modName}` : null;
  if (cacheKey && cache.has(cacheKey)) {
    return cache.get(cacheKey);
  }
  let bundled = false;
  try {
    const raw = await readContainerFileFromArchive(
      socketPath,
      server.id,
      `/opt/factorio/data/${modName}/info.json`,
      { maxBytes: 64 * 1024 },
    );
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      bundled = true;
    }
  } catch {
    bundled = false;
  }
  if (cacheKey) {
    if (cache.size >= MAX_CACHE_ENTRIES * 4) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, bundled);
  }
  return bundled;
}

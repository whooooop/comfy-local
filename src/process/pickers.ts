import type { ExecutedOutput, HistoryEntry } from '../comfy/client.js';

export type Picker = (entry: HistoryEntry, graph?: unknown) => ExecutedOutput | null;

/** Pick the first output in a given bucket across all nodes. */
function firstInBucket(bucket: string): Picker {
  return (entry) => {
    for (const nodeId of Object.keys(entry.outputs)) {
      const arr = entry.outputs[nodeId]?.[bucket];
      if (arr && arr.length) return arr[0];
    }
    return null;
  };
}

/** Pick the first output of a specific node id, scanning all its buckets. */
function byNode(nodeId: string): Picker {
  return (entry) => {
    const node = entry.outputs[nodeId];
    if (!node) return null;
    for (const bucket of Object.keys(node)) {
      const arr = node[bucket];
      if (arr && arr.length) return arr[0];
    }
    return null;
  };
}

/** Resolve a picker name from a manifest stage into a Picker function.
 *  Supported: first-image, first-video, first-gltf, first-audio, by-node:<id>. */
export function getPicker(name: string): Picker {
  const spec = name.trim();
  if (spec.startsWith('by-node:')) {
    const id = spec.slice('by-node:'.length).trim();
    return byNode(id);
  }
  switch (spec) {
    case 'first-image':
      return firstInBucket('images');
    case 'first-video':
      // VHS_VideoCombine etc. emit under "gifs"; some nodes use "videos".
      return (entry) => firstInBucket('gifs')(entry) ?? firstInBucket('videos')(entry);
    case 'first-gltf':
      return (entry) =>
        firstInBucket('gltf')(entry) ??
        firstInBucket('meshes')(entry) ??
        firstInBucket('3d')(entry);
    case 'first-audio':
      return firstInBucket('audio');
    default:
      throw new Error(`unknown output picker: "${name}"`);
  }
}

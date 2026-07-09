/** Content types for the artifacts the station produces. Deliberately tiny —
 *  the set of outputs is bounded by the manifest `output` enum, not by whatever
 *  a user uploads, so a full mime database would be dead weight. */
const BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  obj: 'model/obj',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json',
};

export function mimeForPath(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = filePath.slice(dot + 1).toLowerCase();
  return BY_EXT[ext] ?? 'application/octet-stream';
}

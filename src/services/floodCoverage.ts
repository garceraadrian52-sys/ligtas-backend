// LigTAS flood coverage contract. Keep the mobile copy and generated web copy in sync.
export type Coordinate = [number, number];
type Point = { latitude: number; longitude: number };
type Input = { id: string; position: Coordinate | null; paths: Coordinate[][]; roadId?: string; createdAt?: number | null; waterLevel?: string };
type Edge = { start: Coordinate; end: Coordinate; dx: number; dy: number; length: number; bounds: number[]; roadId?: string };
type Interval = [number, number];

const metres = 111320;
const longitudeMetres = metres * Math.cos(14.82 * Math.PI / 180);
const epsilon = 0.001; // 1 mm for arithmetic and serialization noise on the same geometry.
const roadTolerance = 0.75; // Only for near-collinear segments with the same mapped road ID.
const pointTolerance = 5; // Existing point-marker tolerance, never used to join lines.

export function floodCoordinate(value: any): Coordinate | null {
  const source = value?.locationPoint || value?.coordinates || value;
  const fields = [value?.latitude ?? source?.latitude ?? source?.lat ?? source?._latitude ?? source?.[0],
    value?.longitude ?? source?.longitude ?? source?.lng ?? source?._longitude ?? source?.[1]];
  if (fields.some(field => typeof field !== 'number' && (typeof field !== 'string' || !field.trim()))) return null;
  const [latitude, longitude] = fields.map(Number);
  return Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? [latitude, longitude] : null;
}

export function savedFloodPaths(record: any, inside: (point: Point) => boolean): Coordinate[][] {
  const raw = record.path ?? record.points ?? record.route ?? record.polyline;
  const paths: Coordinate[][] = [];
  let path: Coordinate[] = [];
  if (!Array.isArray(raw)) return paths;
  for (const value of raw) {
    const point = floodCoordinate(value);
    if (point && inside({ latitude: point[0], longitude: point[1] })) {
      path.push(point);
    } else {
      if (path.length > 1) paths.push(path);
      path = [];
    }
  }
  if (path.length > 1) paths.push(path);
  return paths.filter(points => points.some(point => distance(points[0], point) > epsilon));
}

export function inactiveFloodReport(record: { status?: unknown; verification?: unknown; reportStatus?: unknown }) {
  return [record.status, record.verification, record.reportStatus].some(value =>
    ['resolved', 'rejected', 'denied', 'invalid', 'cancelled', 'deactivated', 'expired'].includes(String(value ?? '').trim().toLowerCase()));
}

function distance(a: Coordinate, b: Coordinate) {
  return Math.hypot((b[0] - a[0]) * metres, (b[1] - a[1]) * longitudeMetres);
}

function edge(start: Coordinate, end: Coordinate, roadId?: string): Edge {
  const dx = (end[1] - start[1]) * longitudeMetres;
  const dy = (end[0] - start[0]) * metres;
  return { start, end, dx, dy, length: Math.hypot(dx, dy), bounds: bounds([start, end]), roadId };
}

function edges(input: Input) {
  return input.paths.flatMap(path => path.slice(1).map((point, i) => edge(path[i], point, input.roadId)))
    .filter(segment => segment.length > epsilon);
}

function bounds(points: Coordinate[]) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [lat, lng] of points) {
    box[0] = Math.min(box[0], lat); box[1] = Math.min(box[1], lng);
    box[2] = Math.max(box[2], lat); box[3] = Math.max(box[3], lng);
  }
  return box;
}

function touchesBounds(a: number[], b: number[], tolerance: number) {
  return a[0] <= b[2] + tolerance / metres && b[0] <= a[2] + tolerance / metres
    && a[1] <= b[3] + tolerance / longitudeMetres && b[1] <= a[3] + tolerance / longitudeMetres;
}

function pointAlong(segment: Edge, along: number): Coordinate {
  if (along <= epsilon) return segment.start;
  if (segment.length - along <= epsilon) return segment.end;
  const t = along / segment.length;
  return [segment.start[0] + (segment.end[0] - segment.start[0]) * t,
    segment.start[1] + (segment.end[1] - segment.start[1]) * t];
}

// Distance interval on a already represented by b. Test lateral separation at both
// ends of the intersection to exclude crossings and differently aligned roads.
function overlap(a: Edge, b: Edge): Interval | null {
  const tolerance = typeof a.roadId === 'string' && a.roadId && a.roadId === b.roadId ? roadTolerance : epsilon;
  if (!touchesBounds(a.bounds, b.bounds, tolerance)) return null;
  const sine = Math.abs(a.dx * b.dy - a.dy * b.dx) / (a.length * b.length);
  if (sine > 0.035) return null; // Approximately two degrees, independent of direction.
  const project = (point: Coordinate) => {
    const x = (point[1] - a.start[1]) * longitudeMetres, y = (point[0] - a.start[0]) * metres;
    return (a.dx * x + a.dy * y) / a.length;
  };
  const first = project(b.start), last = project(b.end);
  const from = Math.max(0, Math.min(first, last)), to = Math.min(a.length, Math.max(first, last));
  if (to - from <= epsilon || Math.abs(last - first) <= epsilon) return null;
  const separation = (along: number) => {
    const t = (along - first) / (last - first);
    const x = (b.start[1] - a.start[1]) * longitudeMetres + t * b.dx;
    const y = (b.start[0] - a.start[0]) * metres + t * b.dy;
    return Math.abs(a.dx * y - a.dy * x) / a.length;
  };
  return separation(from) <= tolerance && separation(to) <= tolerance ? [from, to] : null;
}

function connected(a: Edge, b: Edge) {
  if (!touchesBounds(a.bounds, b.bounds, roadTolerance)) return false;
  if (overlap(a, b)) return true;
  // Shared saved vertices connect bends or branches, never proximity across a gap.
  return [a.start, a.end].some(point => [b.start, b.end].some(other => distance(point, other) <= epsilon));
}

function uniqueCoverage(segments: Edge[]) {
  const drawn: Edge[] = [];
  for (const segment of segments) {
    const intervals: Interval[] = [];
    for (const other of drawn) {
      const interval = overlap(segment, other);
      if (interval) intervals.push(interval);
    }
    intervals.sort((a, b) => a[0] - b[0]);
    let cursor = 0;
    for (const [from, to] of intervals) {
      if (from - cursor > epsilon) drawn.push(edge(pointAlong(segment, cursor), pointAlong(segment, from), segment.roadId));
      cursor = Math.max(cursor, to);
    }
    if (segment.length - cursor > epsilon) drawn.push(edge(pointAlong(segment, cursor), segment.end, segment.roadId));
  }
  // Combine uninterrupted edges for round joins at bends. Keep branches in the same layer.
  const key = (p: Coordinate) => p.map(value => value.toFixed(8)).join(',');
  const nodes = new Map<string, number[]>();
  const endpoints = drawn.map(({ start, end }, index) => [key(start), key(end)].map(node => {
    if (!nodes.has(node)) nodes.set(node, []);
    nodes.get(node)!.push(index);
    return node;
  }));
  const visited = new Set<number>();
  const paths: Coordinate[][] = [];
  const walk = (first: number, start: string) => {
    const path: Coordinate[] = [];
    let index = first, node = start;
    while (!visited.has(index)) {
      visited.add(index);
      const reverse = endpoints[index][1] === node;
      const item = drawn[index];
      if (!path.length) path.push(reverse ? item.end : item.start);
      path.push(reverse ? item.start : item.end);
      node = endpoints[index][reverse ? 0 : 1];
      const incident = nodes.get(node)!;
      if (incident.length !== 2) break;
      index = incident[0] === index ? incident[1] : incident[0];
    }
    paths.push(path);
  };
  for (const [node, incident] of nodes) {
    if (incident.length !== 2) for (const index of incident) if (!visited.has(index)) walk(index, node);
  }
  endpoints.forEach(([node], index) => { if (!visited.has(index)) walk(index, node); });
  return paths;
}

const waterLevels = ['Ankle Deep', 'Knee Deep', 'Waist Deep', 'Chest Deep'];

export function consolidateFloodCoverage<T extends Input>(input: readonly T[], includeCoverage = true) {
  const records = [...input].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const geometry = records.map(record => ({ segments: edges(record), bounds: bounds(record.paths.flat()) }));
  const parents = records.map((_, index) => index);
  const root = (index: number) => {
    while (parents[index] !== index) { parents[index] = parents[parents[index]]; index = parents[index]; }
    return index;
  };
  // Sweep report extents by latitude before testing individual edges.
  const ordered = geometry.map((item, index) => ({ ...item, index })).filter(item => item.segments.length)
    .sort((a, b) => a.bounds[0] - b.bounds[0]);
  ordered.forEach((a, i) => {
    for (let j = i + 1; j < ordered.length && ordered[j].bounds[0] <= a.bounds[2] + roadTolerance / metres; j++) {
      const b = ordered[j];
      const first = root(a.index), second = root(b.index);
      if (first !== second && touchesBounds(a.bounds, b.bounds, roadTolerance)
        && a.segments.some(segment => b.segments.some(other => connected(segment, other)))) parents[second] = first;
    }
  });
  const groups = new Map<number, number[]>();
  const markers: number[][] = [];
  records.forEach((record, index) => {
    if (!geometry[index].segments.length && record.position) {
      const group = markers.find(items => items.every(other => distance(record.position!, records[other].position!) <= pointTolerance));
      if (group) { group.push(index); return; }
      markers.push([index]);
      return;
    }
    const key = root(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(index);
  });
  return [...groups.values(), ...markers].sort((a, b) => a[0] - b[0]).map(indices => {
    const members = indices.map(index => records[index]);
    const rank = members.reduce((highest, { waterLevel }) => {
      const label = typeof waterLevel === 'string' ? waterLevel.trim().toLowerCase() : '';
      return Math.max(highest, waterLevels.findIndex(level => level.toLowerCase() === label));
    }, -1);
    return { members, paths: !includeCoverage ? [] : members.length === 1 ? members[0].paths : uniqueCoverage(indices.flatMap(index => geometry[index].segments)),
      highestWaterLevel: waterLevels[rank] ?? null };
  });
}

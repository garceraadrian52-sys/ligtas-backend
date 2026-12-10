// LigTAS flood coverage contract. Keep the mobile copy and generated web copy in sync.
export type Coordinate = [number, number];
type Point = { latitude: number; longitude: number };
type RoadIdentity = { roadId?: string; roadName?: string };
type Input = RoadIdentity & { id: string; position: Coordinate | null; paths: Coordinate[][]; createdAt?: number | null; waterLevel?: string };
type Edge = RoadIdentity & { start: Coordinate; end: Coordinate; dx: number; dy: number; length: number; bounds: number[]; terminals: Coordinate[] };
type Interval = [number, number];
type CoveredInterval = { range: Interval; retained: Edge };

const metres = 111320;
const longitudeMetres = metres * Math.cos(14.82 * Math.PI / 180);
const epsilon = 0.001; // 1 mm for arithmetic and serialization noise on the same geometry.
const roadTolerance = 0.75; // The same mapped road only, applied laterally and never across an extent gap.
const pointTolerance = 5; // Only on a known matching road.
const coincidentPinTolerance = 1; // GPS rounding on otherwise unidentified pins.

export function floodCoordinate(value: any): Coordinate | null {
  const source = value?.locationPoint || value?.coordinates || value;
  const fields = [value?.latitude ?? source?.latitude ?? source?.lat ?? source?._latitude ?? source?.[0],
    value?.longitude ?? source?.longitude ?? source?.lng ?? source?._longitude ?? source?.[1]];
  if (fields.some(field => typeof field !== 'number' && (typeof field !== 'string' || !field.trim()))) return null;
  const [latitude, longitude] = fields.map(Number);
  return Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? [latitude, longitude] : null;
}

export function floodRoadName(record: { roadName?: unknown; location?: unknown; address?: unknown }) {
  const explicit = typeof record.roadName === 'string' ? record.roadName.trim() : '';
  if (explicit) return explicit;
  const address = record.location ?? record.address;
  if (typeof address !== 'string') return undefined;
  const firstPart = address.split(',')[0].trim().replace(/^near\s+/i, '');
  return /\b(?:street|road|highway|avenue|lane|drive|st\.?|rd\.?)$/i.test(firstPart) ? firstPart : undefined;
}

export function savedFloodPaths(record: any, inside: (point: Point) => boolean): Coordinate[][] {
  const raw = [record.path, record.points, record.route, record.polyline]
    .find(value => Array.isArray(value) && value.length);
  const paths: Coordinate[][] = [];
  const addPath = (values: unknown[]) => {
    let path: Coordinate[] = [];
    const flush = () => {
      if (path.length > 1) paths.push(path);
      path = [];
    };
    for (const value of values) {
      const point = floodCoordinate(value);
      if (point && inside({ latitude: point[0], longitude: point[1] })) path.push(point);
      else {
        flush();
        if (Array.isArray(value)) addPath(value);
      }
    }
    flush();
  };
  if (raw) addPath(raw);
  return paths.filter(points => points.some(point => distance(points[0], point) > epsilon));
}

export function inactiveFloodReport(record: { status?: unknown; verification?: unknown; reportStatus?: unknown }) {
  return [record.status, record.verification, record.reportStatus].some(value =>
    ['resolved', 'rejected', 'denied', 'invalid', 'cancelled', 'deactivated', 'expired'].includes(String(value ?? '').trim().toLowerCase()));
}

function distance(a: Coordinate, b: Coordinate) {
  return Math.hypot((b[0] - a[0]) * metres, (b[1] - a[1]) * longitudeMetres);
}

function edge(start: Coordinate, end: Coordinate, { roadId, roadName }: RoadIdentity = {}, terminals: Coordinate[] = []): Edge {
  const dx = (end[1] - start[1]) * longitudeMetres;
  const dy = (end[0] - start[0]) * metres;
  return { start, end, dx, dy, length: Math.hypot(dx, dy), bounds: bounds([start, end]), roadId, roadName, terminals };
}

function edges(input: Input) {
  return input.paths.flatMap(path => path.slice(1).map((point, i) => edge(path[i], point, input,
    [...(i === 0 ? [path[i]] : []), ...(i === path.length - 2 ? [point] : [])])))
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

function projectedDistance(point: Coordinate, segment: Edge) {
  const x = (point[1] - segment.start[1]) * longitudeMetres;
  const y = (point[0] - segment.start[0]) * metres;
  return (segment.dx * x + segment.dy * y) / segment.length;
}

function onExtent(point: Coordinate, segment: Edge, tolerance: number) {
  const along = projectedDistance(point, segment);
  return along >= -epsilon && along <= segment.length + epsilon
    && distance(point, pointAlong(segment, along)) <= tolerance;
}

function compareRoad(a: RoadIdentity, b: RoadIdentity) {
  if (a.roadId && a.roadId === b.roadId) return 'same';
  if (a.roadName && b.roadName) {
    const normalize = (name: string) => name.trim().toLowerCase().replace(/mcarthur/g, 'macarthur');
    if (normalize(a.roadName) === normalize(b.roadName) && !/walang pangalan/i.test(a.roadName)) return 'same';
    return 'different';
  }
  if (a.roadId && b.roadId) return 'different';
  return 'unknown';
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

function sameMappedRoad(a: Edge, b: Edge) {
  return Boolean(a.roadId && a.roadId === b.roadId);
}

function terminalTouch(point: Coordinate, a: Edge, b: Edge) {
  const mapped = sameMappedRoad(a, b);
  if (!onExtent(point, b, mapped ? roadTolerance : epsilon)) return false;
  if (mapped || distance(point, b.start) <= epsilon || distance(point, b.end) <= epsilon) return true;
  // A surveyed same-road endpoint can meet the interior of another saved extent.
  // With ambiguous topology, only collinear coverage is evidence of the same road.
  const sameNamedWay = compareRoad(a, b) === 'same' && (!a.roadId || !b.roadId);
  const parallel = Math.abs(a.dx * b.dy - a.dy * b.dx) <= 0.035 * a.length * b.length;
  return sameNamedWay || parallel;
}

function connected(a: Edge, b: Edge) {
  if (!touchesBounds(a.bounds, b.bounds, roadTolerance)) return false;
  const road = compareRoad(a, b);
  if (road === 'different') return false;
  if (overlap(a, b)) return true;
  return a.terminals.some(point => terminalTouch(point, a, b)) || b.terminals.some(point => terminalTouch(point, b, a))
    || (sameMappedRoad(a, b) && [a.start, a.end].some(point => onExtent(point, b, epsilon)));
}

function uniqueCoverage(segments: Edge[]) {
  // Move only a rounded terminal that actually projects onto a matching mapped
  // extent. Never extend either segment longitudinally to bridge a gap.
  const aligned = segments.map((segment, index) => {
    const snap = (point: Coordinate) => {
      if (!segment.terminals.includes(point)) return point;
      let best = point, bestDistance = roadTolerance;
      for (const [otherIndex, other] of segments.entries()) {
        if (index === otherIndex || !sameMappedRoad(segment, other) || !terminalTouch(point, segment, other)
          || overlap(segment, other)) continue;
        const along = projectedDistance(point, other);
        const atEnd = along <= epsilon || along >= other.length - epsilon;
        if (atEnd && otherIndex > index) continue;
        const candidate = pointAlong(other, along), delta = distance(point, candidate);
        if (delta < bestDistance) { best = candidate; bestDistance = delta; }
      }
      return best;
    };
    return edge(snap(segment.start), snap(segment.end), segment);
  }).filter(segment => segment.length > epsilon);
  const drawn: Edge[] = [];
  for (const segment of aligned) {
    const intervals: CoveredInterval[] = [];
    for (const other of drawn) {
      const range = overlap(segment, other);
      if (range) intervals.push({ range, retained: other });
    }
    intervals.sort((a, b) => a.range[0] - b.range[0]);
    let cursor = 0;
    let start = segment.start;
    const seam = (along: number, retained: Edge) =>
      pointAlong(retained, projectedDistance(pointAlong(segment, along), retained));
    const append = (end: Coordinate) => {
      if (distance(start, end) > epsilon) drawn.push(edge(start, end, segment));
    };
    for (const { range: [from, to], retained } of intervals) {
      if (from - cursor > epsilon) append(seam(from, retained));
      if (to > cursor) {
        cursor = to;
        start = seam(to, retained);
      }
    }
    if (segment.length - cursor > epsilon) append(segment.end);
  }

  // Split at saved junctions and de-duplication seams so bends and branch endpoints
  // can share a vertex even when a longer retained segment has no vertex there.
  const vertices = drawn.flatMap(({ start, end }) => [start, end]);
  const joined = drawn.flatMap(segment => {
    const interior = vertices.filter(point => onExtent(point, segment, epsilon))
      .map(point => ({ point, along: projectedDistance(point, segment) }))
      .filter(({ along }) => along > epsilon && along < segment.length - epsilon)
      .sort((a, b) => a.along - b.along);
    const points = [segment.start];
    for (const { point } of interior) if (distance(points.at(-1)!, point) > epsilon) points.push(point);
    points.push(segment.end);
    return points.slice(1).map((point, index) => ({ start: points[index], end: point }));
  });
  // Combine uninterrupted edges for round joins at bends. Keep branches in the same layer.
  const key = (p: Coordinate) => p.map(value => value.toFixed(8)).join(',');
  const nodes = new Map<string, number[]>();
  const endpoints = joined.map(({ start, end }, index) => [key(start), key(end)].map(node => {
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
      const item = joined[index];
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

function samePointArea(a: Input, b: Input) {
  const road = compareRoad(a, b);
  return road !== 'different' && distance(a.position!, b.position!) <= (road === 'same' ? pointTolerance : coincidentPinTolerance);
}

function coverageMidpoint(paths: Coordinate[][]) {
  let longest: Edge[] = [], length = 0;
  for (const path of paths) {
    const segments = path.slice(1).map((point, index) => edge(path[index], point));
    const total = segments.reduce((sum, segment) => sum + segment.length, 0);
    if (total > length) { longest = segments; length = total; }
  }
  let halfway = length / 2;
  for (const segment of longest) {
    if (halfway <= segment.length) return pointAlong(segment, halfway);
    halfway -= segment.length;
  }
  return null;
}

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
    if (!geometry[index].segments.length && record.position) return;
    const key = root(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(index);
  });
  records.forEach((record, index) => {
    const pin = record.position;
    if (geometry[index].segments.length || !pin) return;
    const matches = [...groups.values()].filter(items => items.some(other => geometry[other].segments.some(segment => {
      const road = compareRoad(record, segment);
      return road !== 'different' && onExtent(pin, segment, road === 'same' ? roadTolerance : epsilon);
    })));
    // A pin can support a single extent. It cannot join roads across an intersection or gap.
    if (matches.length === 1) { matches[0].push(index); return; }
    const group = markers.find(items => items.every(other => samePointArea(record, records[other])));
    if (group) group.push(index);
    else markers.push([index]);
  });
  const orderedGroups = [...groups.values(), ...markers].map(items => items.sort((a, b) => a - b));
  return orderedGroups.sort((a, b) => a[0] - b[0]).map(indices => {
    const members = indices.map(index => records[index]);
    const rank = members.reduce((highest, { waterLevel }) => {
      const label = typeof waterLevel === 'string' ? waterLevel.trim().toLowerCase() : '';
      return Math.max(highest, waterLevels.findIndex(level => level.toLowerCase() === label));
    }, -1);
    const paths = !includeCoverage ? [] : members.length === 1 ? members[0].paths : uniqueCoverage(indices.flatMap(index => geometry[index].segments));
    return { members, paths, position: coverageMidpoint(paths) ?? members[0].position, highestWaterLevel: waterLevels[rank] ?? null };
  });
}

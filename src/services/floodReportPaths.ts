import { isInBalagtas as isPointInBalagtas } from './balagtasMonitoring';
import { floodCoordinate, savedFloodPaths, type Coordinate } from './floodCoverage';
import { connectedRoadExtent } from './reportRoadRouting';
import { ROAD_NETWORK } from './roadNetworkData';

type Point = { latitude: number; longitude: number };
const toPoint = ([latitude, longitude]: Coordinate): Point => ({ latitude, longitude });
const toCoordinate = ({ latitude, longitude }: Point): Coordinate => [latitude, longitude];
const metres = 111320;
const longitudeMetres = metres * Math.cos(14.82 * Math.PI / 180);
const snapDistance = 40;
const pathsByRoad = new Map<string, typeof ROAD_NETWORK>();
const roadNameKey = (name: string) => name.trim().toLowerCase().replace(/mcarthur/g, 'macarthur');
const roadKey = (road: (typeof ROAD_NETWORK)[number]) =>
  /walang pangalan/i.test(road.name) ? road.id : roadNameKey(road.name);
for (const road of ROAD_NETWORK) {
  const key = roadKey(road);
  const ways = pathsByRoad.get(key) ?? [];
  ways.push(road);
  pathsByRoad.set(key, ways);
}

function distanceToWay(pin: Point, points: Point[]) {
  let nearest = Infinity;
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1], b = points[index];
    const x = (pin.longitude - a.longitude) * longitudeMetres;
    const y = (pin.latitude - a.latitude) * metres;
    const dx = (b.longitude - a.longitude) * longitudeMetres;
    const dy = (b.latitude - a.latitude) * metres;
    const lengthSquared = dx * dx + dy * dy;
    if (!lengthSquared) continue;
    const fraction = Math.max(0, Math.min(1, (x * dx + y * dy) / lengthSquared));
    nearest = Math.min(nearest, Math.hypot(x - fraction * dx, y - fraction * dy));
  }
  return nearest;
}

const distance = (a: Point, b: Point) =>
  Math.hypot((a.longitude - b.longitude) * longitudeMetres, (a.latitude - b.latitude) * metres);

function snapExtent(start: Point, end: Point, roadId?: string, roadName?: string) {
  if (!isPointInBalagtas(start) || !isPointInBalagtas(end) || distance(start, end) < 0.01) return;
  const selected = ROAD_NETWORK.find(road => road.id === roadId);
  const key = selected ? roadKey(selected) : typeof roadName === 'string' ? roadNameKey(roadName) : '';
  const named = pathsByRoad.get(key);
  const candidates = (named ? [named] : [...pathsByRoad.values()]).flatMap(ways => {
    const startDistance = Math.min(...ways.map(way => distanceToWay(start, way.coordinates)));
    const endDistance = Math.min(...ways.map(way => distanceToWay(end, way.coordinates)));
    return startDistance <= snapDistance && endDistance <= snapDistance
      ? [{ ways, score: startDistance + endDistance }] : [];
  }).sort((a, b) => a.score - b.score);
  let best: { path: Point[]; score: number; way: (typeof ROAD_NETWORK)[number] } | undefined;
  for (const { ways, score } of candidates) {
    if (best && score > best.score + 1) break;
    const path = connectedRoadExtent(start, end, ways, false);
    if (!path || path.length < 2) continue;
    const length = path.slice(1).reduce((total, point, index) => total + distance(path[index], point), 0);
    // A disconnected way or a long detour is not evidence of reported coverage.
    if (length > distance(start, end) * 2.5 + snapDistance) continue;
    if (best) return;
    best = { path, score, way: ways[0] };
  }
  if (!best) return;
  return {
    paths: [best.path.map(toCoordinate)],
    roadId: roadId ?? best.way.id,
    roadName: best.way.name,
  };
}

export function floodReportGeometry(record: any) {
  const paths = savedFloodPaths(record, isPointInBalagtas);
  const roadId = record.matchedRoadId ?? record.selectedRoadId;
  const roadName = typeof record.roadName === 'string' ? record.roadName : undefined;
  const saved = { paths, roadId, roadName };
  // Full saved routes and explicit breaks are authoritative.
  if (paths.length === 1 && paths[0].length === 2) {
    const [start, end] = paths[0].map(toPoint);
    return snapExtent(start, end, roadId, roadName) ?? saved;
  }
  if (paths.length || [record.path, record.points, record.route, record.polyline]
    .some(value => Array.isArray(value) && value.length)) return saved;

  const start = floodCoordinate(record.affectedStart) ?? floodCoordinate(record);
  const end = floodCoordinate(record.affectedEnd);
  if (!start || !end) return saved;
  return snapExtent(toPoint(start), toPoint(end), roadId, roadName) ?? saved;
}

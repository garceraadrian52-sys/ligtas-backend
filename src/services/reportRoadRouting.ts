import { ROAD_NETWORK } from './roadNetworkData';
import { isInBalagtas as isPointInBalagtas } from './balagtasMonitoring';
type Point = { latitude: number; longitude: number };
type MappedRoad = { coordinates: Point[] };
const metres = (a: Point, b: Point) => Math.hypot((b.longitude-a.longitude)*111320*Math.cos(a.latitude*Math.PI/180),(b.latitude-a.latitude)*111320);
// Join actual shared road vertices, retaining every bend instead of drawing a chord
// when the selected stretch spans multiple map records.
export function connectedRoadExtent(start: Point, end: Point, roads: MappedRoad[] = ROAD_NETWORK, includeIncidentPins = true): Point[] | null {
 const nodes: Point[]=[];const keys=new Map<string,number>();const edges=new Map<number,Map<number,number>>();
 const node=(point:Point)=>{const key=point.latitude.toFixed(7)+','+point.longitude.toFixed(7);let id=keys.get(key);if(id===undefined){id=nodes.length;nodes.push(point);keys.set(key,id);edges.set(id,new Map());}return id;};
 const connect=(a:number,b:number)=>{const length=metres(nodes[a],nodes[b]);if(length>0){edges.get(a)!.set(b,length);edges.get(b)!.set(a,length);}};
 type Projection={point:Point;distance:number;a:number;b:number;t:number};
 const nearest: (Projection|null)[]=[null,null];
 for(const road of roads)for(let i=1;i<road.coordinates.length;i++){
  const a=road.coordinates[i-1],b=road.coordinates[i];if(!isPointInBalagtas(a)||!isPointInBalagtas(b))continue;
  const ai=node(a),bi=node(b);connect(ai,bi);
  for(const [index,pin] of [start,end].entries()){
   const sx=111320*Math.cos(pin.latitude*Math.PI/180),dx=(b.longitude-a.longitude)*sx,dy=(b.latitude-a.latitude)*111320;
   const len=dx*dx+dy*dy;if(!len)continue;
   const t=Math.max(0,Math.min(1,(((pin.longitude-a.longitude)*sx)*dx+((pin.latitude-a.latitude)*111320)*dy)/len));
   const point={latitude:a.latitude+(b.latitude-a.latitude)*t,longitude:a.longitude+(b.longitude-a.longitude)*t};
   const distance=metres(pin,point);if(distance<=40&&(!nearest[index]||distance<nearest[index]!.distance))nearest[index]={point,distance,a:ai,b:bi,t};
  }
 }
 if(!nearest[0]||!nearest[1])return null;
 const ids=nearest.map(item=>{const match=item!;const id=node(match.point);connect(id,match.a);connect(id,match.b);return id;});
 if(nearest[0].a===nearest[1].a&&nearest[0].b===nearest[1].b)connect(ids[0],ids[1]);
 const distance=new Map<number,number>([[ids[0],0]]);const previous=new Map<number,number>();const pending=new Set<number>([ids[0]]);const visited=new Set<number>();
 while(pending.size){
  let current=-1,best=Infinity;for(const id of pending){const value=distance.get(id)!;if(value<best){best=value;current=id;}}
  pending.delete(current);if(current===ids[1])break;visited.add(current);
  for(const [next,length] of edges.get(current)??[]){if(visited.has(next))continue;const candidate=best+length;if(candidate<(distance.get(next)??Infinity)){distance.set(next,candidate);previous.set(next,current);pending.add(next);}}
 }
 if(!distance.has(ids[1]))return null;
 const path:Point[]=[];let current=ids[1];for(let count=0;count<=nodes.length;count++){path.push(nodes[current]);if(current===ids[0])break;const parent=previous.get(current);if(parent===undefined)return null;current=parent;}
 path.reverse();return (includeIncidentPins ? [start,...path,end] : path).filter((point,index,array)=>index===0||metres(array[index-1],point)>0.01);
}

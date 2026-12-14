import {readFileSync,statSync} from 'node:fs';
import {isIP} from 'node:net';
import {Reader,type CityResponse} from 'mmdb-lib';

export type Place = {country:string|null;asn:number|null;latitude:number|null;longitude:number|null};
type Record = {
  country?:{iso_code?:string};registered_country?:{iso_code?:string};location?:{latitude?:number;longitude?:number};
  autonomous_system_number?:number;
};
type Loaded = {path:string;modified:number;reader:Reader<CityResponse>};
const loaded = new Map<string,Loaded>();

// Administrators may provide MaxMind DB files (country/city and ASN). Without them the
// sign-in risk uses device and network signals only.
function database(setting:string) {
  const path = process.env[setting];
  if (!path) return;
  try {
    const modified = statSync(path).mtimeMs;
    const cached = loaded.get(setting);
    if (cached?.path===path && cached.modified===modified) return cached.reader;
    const reader = new Reader<CityResponse>(readFileSync(path));
    loaded.set(setting,{path,modified,reader});
    return reader;
  } catch {
    loaded.delete(setting);
  }
}

export const geoipConfigured = () => !!database('SECURITY_DETECT_GEOIP_DB') || !!database('SECURITY_DETECT_GEOIP_ASN_DB');

export function locate(address:string|null):Place|undefined {
  if (!address || !isIP(address)) return;
  const places = [database('SECURITY_DETECT_GEOIP_DB'),database('SECURITY_DETECT_GEOIP_ASN_DB')];
  if (!places.some(Boolean)) return;
  const place:Place = {country:null,asn:null,latitude:null,longitude:null};
  for (const reader of places) {
    let record:Record|null = null;
    try { record = (reader?.get(address) ?? null) as Record|null; } catch { record = null; }
    if (!record) continue;
    place.country ??= record.country?.iso_code ?? record.registered_country?.iso_code ?? null;
    place.asn ??= typeof record.autonomous_system_number==='number' ? record.autonomous_system_number : null;
    if (place.latitude===null && typeof record.location?.latitude==='number' && typeof record.location.longitude==='number') {
      place.latitude = record.location.latitude;
      place.longitude = record.location.longitude;
    }
  }
  return place;
}

export function distanceKm(a:{latitude:number;longitude:number},b:{latitude:number;longitude:number}) {
  const radians = (value:number) => value*Math.PI/180;
  const dLat = radians(b.latitude-a.latitude);
  const dLon = radians(b.longitude-a.longitude);
  const h = Math.sin(dLat/2)**2+Math.cos(radians(a.latitude))*Math.cos(radians(b.latitude))*Math.sin(dLon/2)**2;
  return 2*6371*Math.asin(Math.min(1,Math.sqrt(h)));
}

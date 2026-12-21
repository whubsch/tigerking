import { useSettingsStore } from "../stores/useSettingsStore";

const QLEVER_OSM_ENDPOINT = "https://qlever.dev/api/osm-planet";
const OSM_WAY_PREFIX = "https://www.openstreetmap.org/way/";

const OSM_PREFIXES = `
PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX osm: <https://www.openstreetmap.org/>
PREFIX osmrel: <https://www.openstreetmap.org/relation/>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
`;

interface SparqlWayResponse {
  results: {
    bindings: Array<{ way: { value: string } }>;
  };
}

/**
 * Builds the query body that selects TIGER ways still needing review.
 * `areaPattern` must bind `?area` to a WKT geometry.
 *
 * Mirrors the filters of the former Overpass query: highway ways with
 * tiger:reviewed=no and no fixme:tigerking, minus service/cycleway/footway/
 * proposed/path (and track unless includeTracks is enabled).
 */
const buildTigerWayQuery = (
  areaPattern: string,
  includeTracks: boolean,
): string => {
  const ignoredHighways = [
    "service",
    "cycleway",
    "footway",
    "proposed",
    "path",
  ];
  if (!includeTracks) ignoredHighways.push("track");
  const ignoredList = ignoredHighways.map((h) => `"${h}"`).join(", ");

  return `${OSM_PREFIXES}
SELECT DISTINCT ?way WHERE {
  ${areaPattern}
  ?way rdf:type osm:way ;
       osmkey:highway ?highway ;
       osmkey:tiger:reviewed "no" ;
       geo:hasGeometry/geo:asWKT ?wayGeom .
  FILTER NOT EXISTS { ?way osmkey:fixme:tigerking ?fixme }
  FILTER (?highway NOT IN (${ignoredList}))
  FILTER geof:sfIntersects(?area, ?wayGeom)
}`;
};

const fetchWayIds = async (query: string): Promise<number[]> => {
  const params = new URLSearchParams({ query });
  const response = await fetch(`${QLEVER_OSM_ENDPOINT}?${params.toString()}`, {
    headers: { Accept: "application/sparql-results+json" },
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `QLever request failed (status ${response.status}). ${detail.slice(0, 300)}`,
    );
  }

  const data: SparqlWayResponse = await response.json();
  return data.results.bindings
    .map((binding) => binding.way.value)
    .filter((iri) => iri.startsWith(OSM_WAY_PREFIX))
    .map((iri) => Number(iri.slice(OSM_WAY_PREFIX.length)))
    .filter((id) => Number.isInteger(id) && id > 0);
};

/**
 * Fetches the IDs of TIGER ways needing review inside a relation.
 * The data is a periodic QLever snapshot, so IDs may be slightly stale;
 * callers should re-check each way against the live OSM API.
 */
export const fetchWayIdsInRelation = async (
  relationId: string,
): Promise<number[]> => {
  if (!/^\d+$/.test(relationId)) {
    throw new Error(`Invalid relation ID: ${relationId}`);
  }
  const includeTracks = useSettingsStore.getState().includeTracks;
  const query = buildTigerWayQuery(
    `osmrel:${relationId} geo:hasGeometry/geo:asWKT ?area .`,
    includeTracks,
  );
  return fetchWayIds(query);
};

/**
 * Fetches the IDs of TIGER ways needing review inside a bounding box.
 * @param bbox - [south, west, north, east]
 */
export const fetchWayIdsInBbox = async (bbox: number[]): Promise<number[]> => {
  if (bbox.length !== 4 || !bbox.every(Number.isFinite)) {
    throw new Error("Invalid bounding box");
  }
  const [south, west, north, east] = bbox;
  const polygon = `POLYGON((${west} ${south}, ${east} ${south}, ${east} ${north}, ${west} ${north}, ${west} ${south}))`;
  const includeTracks = useSettingsStore.getState().includeTracks;
  const query = buildTigerWayQuery(
    `BIND("${polygon}"^^geo:wktLiteral AS ?area)`,
    includeTracks,
  );
  return fetchWayIds(query);
};

interface WikidataResult {
  area: string;
  label: string;
  osm_id: string;
}

interface WikidataResponse {
  head: {
    vars: string[];
  };
  results: {
    bindings: Array<{
      area: { type: string; value: string };
      label: { type: string; value: string };
      osm_id: { type: string; value: string };
    }>;
  };
}

async function fetchWikidataAdministrativeAreas(
  count: number = 3,
): Promise<WikidataResult[]> {
  try {
    const sparqlQuery = `
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
SELECT DISTINCT ?area ?label ?osm_id WHERE {
  ?area wdt:P31/wdt:P279* ?type;      # instance/subclass of
        wdt:P17 wd:Q30;               # country: United States
        wdt:P402 ?osm_id.             # has OSM relation ID
  ?area rdfs:label ?label

  VALUES ?type { wd:Q47168 wd:Q17343829 }  # US administrative entity types

  FILTER (LANG(?label) = "en") .
  }
ORDER BY RAND()
LIMIT ${count}
`;

    const endpoint = "https://qlever.dev/api/wikidata/";
    const params = new URLSearchParams({
      query: sparqlQuery,
      format: "json",
    });

    const url = `${endpoint}?${params.toString()}`;

    const response = await fetch(url);

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data: WikidataResponse = await response.json();

    // Transform the response to a more usable format
    const transformedResults: WikidataResult[] = data.results.bindings.map(
      (binding) => ({
        area: binding.area.value,
        label: binding.label.value,
        osm_id: binding.osm_id.value,
      }),
    );

    return transformedResults;
  } catch (error) {
    console.error("Error fetching Wikidata administrative areas:", error);
    throw error;
  }
}

export default fetchWikidataAdministrativeAreas;

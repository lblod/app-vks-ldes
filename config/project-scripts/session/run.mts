#!/usr/bin/env -S node --experimental-strip-types
/**
 * Seed, list or clean a fake `mu-identifier` session in the local
 * triplestore, so the vks-design-service can be called with a
 * `mu-session-id` header instead of going through the vendor login flow.
 *
 * This is a development-only helper for the app-vks-ldes stack. It writes
 * straight to `triplestore:8890`, bypassing `sparql-parser`, so it is only
 * meaningful in a local stack where:
 *
 *  - `AUTH_CHECK_TYPE` is overridden to `session_group` for the `vks` service
 *    (see `docker-compose.override.yml`). In the default `agent` setup the
 *    service reads `muAccount:canActOnBehalfOf` from `graphs/private` and
 *    ignores the sessions seeded here.
 *  - The unit data (including `owl:sameAs` links to OVO) lives in
 *    `graphs/public`, as loaded by `config/migrations`.
 *
 * `lib/middleware.ts` accepts a request when the `mu-session-id` header
 * resolves, in the sessions graph, to a `besluit:Bestuurseenheid` and one of
 * the roles it accepts. The design queries in `lib/db/ar-designs.ts` then
 * filter designs by the unit's organisation (`owl:sameAs ?ovoUri`).
 *
 * Usage, from the project root:
 *   mu script project-scripts session --name Gent
 *   mu script project-scripts session --unit <bestuurseenheid-uri> --role IRGN-schrijver
 *   mu script project-scripts session --list
 *   mu script project-scripts session --clean
 */
import { randomUUID } from 'node:crypto';

const DEFAULT_ENDPOINT = 'http://triplestore:8890/sparql';
const SESSIONS_GRAPH = 'http://mu.semte.ch/graphs/sessions';
const PUBLIC_GRAPH = 'http://mu.semte.ch/graphs/public';
const SESSION_PREFIX = 'http://mu.semte.ch/tests/sessions/';
const LDES_GRAPH = 'http://mu.semte.ch/graphs/awv/ldes';

/** Roles accepted by the middleware (`lib/middleware.ts`). */
const ROLES = [
  'GelinktNotuleren-lezer',
  'GelinktNotuleren-schrijver',
  'GelinktNotuleren-publiceerder',
  'GelinktNotuleren-ondertekenaar',
  'IRGN-schrijver',
] as const;

const DEFAULT_ROLE = 'IRGN-schrijver';

type Options = {
  endpoint: string;
  name?: string;
  unit?: string;
  role: (typeof ROLES)[number];
  session?: string;
  list: boolean;
  clean: boolean;
};

const USAGE = `Usage: mu script project-scripts session [options]

  --name <substring>   resolve a unit by label (shows candidates)
  --unit <uri>         the besluit:Bestuurseenheid the session acts as
  --role <role>        session role, one of: ${ROLES.join(', ')}
                       (default: ${DEFAULT_ROLE})
  --session <uri>      reuse a session id instead of generating one
  --endpoint <url>     SPARQL endpoint (default: ${DEFAULT_ENDPOINT})
  --list               list the sessions seeded by this script
  --clean              delete every session seeded by this script

The endpoint must be the raw triplestore, not sparql-parser: the sessions
graph is not readable or writable through the parser's access rules.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    endpoint: DEFAULT_ENDPOINT,
    role: DEFAULT_ROLE,
    list: false,
    clean: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) fail(`Missing value for ${arg}\n\n${USAGE}`);
      return next;
    };
    switch (arg) {
      case '--name':
        options.name = value();
        break;
      case '--unit':
        options.unit = value();
        break;
      case '--role': {
        const role = value();
        if (!(ROLES as readonly string[]).includes(role)) {
          fail(`Unknown role "${role}". Accepted: ${ROLES.join(', ')}`);
        }
        options.role = role as Options['role'];
        break;
      }
      case '--session':
        options.session = value();
        break;
      case '--endpoint':
        options.endpoint = value();
        break;
      case '--list':
        options.list = true;
        break;
      case '--clean':
        options.clean = true;
        break;
      case '--help':
      case '-h':
        console.log(USAGE);
        process.exit(0);
      // process.exit functions as a break, but eslint doesn't detect it
      // eslint-disable-next-line no-fallthrough
      default:
        fail(`Unknown argument "${arg}"\n\n${USAGE}`);
    }
  }
  if (options.name !== undefined && options.unit !== undefined) {
    fail('--name and --unit are mutually exclusive');
  }
  return options;
}

// Virtuoso needs the desired result format in the query string.
async function sparqlSelect(
  endpoint: string,
  query: string,
): Promise<Record<string, string>[]> {
  const url = new URL(endpoint);
  url.searchParams.set('query', query);
  url.searchParams.set('format', 'application/sparql-results+json');
  const response = await request(url.toString(), {
    headers: { Accept: 'application/sparql-results+json' },
  });
  const body = (await response.json()) as {
    results: { bindings: Record<string, { value: string }>[] };
  };
  return body.results.bindings.map(fieldValues);
}

/**
 * Turn a SPARQL JSON result binding into `{ name: value }`, skipping variables
 * that are unbound in this row (`OPTIONAL`). Callers still read through
 * `field()`, since `noUncheckedIndexedAccess` types lookups as optional.
 */
function fieldValues(
  binding: Record<string, { value: string }>,
): Record<string, string> {
  const row: Record<string, string> = {};
  for (const [name, term] of Object.entries(binding)) {
    if (term.value !== undefined) row[name] = term.value;
  }
  return row;
}

function field(row: Record<string, string>, name: string): string {
  const value = row[name];
  if (value === undefined) {
    fail(`The SPARQL endpoint returned a row without ?${name}`);
  }
  return value;
}

async function sparqlUpdate(endpoint: string, update: string): Promise<void> {
  await request(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sparql-update' },
    body: update,
  });
}

async function request(url: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    // Report the endpoint, not the URL-encoded query in the query string.
    const endpoint = new URL(url).origin + new URL(url).pathname;
    fail(
      `Could not reach ${endpoint}: ${error instanceof Error ? error.message : error}\n` +
        'Use --endpoint to point at another SPARQL endpoint.',
    );
  }
  if (!response.ok) {
    const body = await response.text();
    fail(`${url} responded ${response.status}: ${body.trim()}`);
  }
  return response;
}

function escapeUri(value: string): string {
  // Same restrictions as sparqlEscapeUri from `mu`: no '<', '>', spaces,
  // quotes, braces or control characters, so the URI fits between <...>.
  // eslint-disable-next-line no-control-regex
  if (/[<>"{}|^`\\\s\x00-\x1f]/.test(value)) {
    fail(`Invalid URI: ${value}`);
  }
  return value;
}

function escapeString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

type Unit = { uri: string; label: string; ovos: string[] };

/**
 * Number of AR-designs `getARDesigns` would return for a unit, summed over
 * every organisation the unit is linked to through `owl:sameAs`. A unit
 * without one gets no entry.
 *
 * The unit/Ovo pairs are passed to the query and it groups by unit, so a
 * design reachable through more than one of a unit's OVOs is counted once.
 * The joins mirror `lib/db/ar-designs.ts`.
 */
async function countDesigns(
  endpoint: string,
  units: Unit[],
): Promise<Map<string, number>> {
  const pairs = units.flatMap((unit) =>
    unit.ovos.map((ovo) => `(<${escapeUri(unit.uri)}> <${escapeUri(ovo)}>)`),
  );
  if (pairs.length === 0) return new Map();

  const rows = await sparqlSelect(
    endpoint,
    /* sparql */ `
    PREFIX mobiliteit: <https://data.vlaanderen.be/ns/mobiliteit#>
    PREFIX arOntwerp: <https://data.vlaanderen.be/ns/mobiliteit#AanvullendReglementOntwerp.>
    PREFIX relatie: <https://wegenenverkeer.data.vlaanderen.be/ns/implementatieelement#RelatieObject.>
    PREFIX onderdeel: <https://wegenenverkeer.data.vlaanderen.be/ns/onderdeel#>
    PREFIX mu: <http://mu.semte.ch/vocabularies/core/>
    PREFIX dct: <http://purl.org/dc/terms/>

    SELECT ?unit (COUNT(DISTINCT ?uri) as ?count) WHERE {
      VALUES (?unit ?ovo) { ${pairs.join(' ')} }
      GRAPH <${LDES_GRAPH}> {
        ?uri
          a mobiliteit:AanvullendReglementOntwerp ;
          mu:uuid ?id ;
          arOntwerp:naam ?name ;
          dct:issued ?date .

        ?uri ^relatie:bron [
          a onderdeel:BevatMaatregelOntwerp ;
          relatie:doel ?measureDesign
        ] .

        ?measureDesign
          a mobiliteit:MobiliteitsmaatregelOntwerp .

        ?measureDesign ^relatie:bron [
          a onderdeel:IsGebaseerdOp ;
          relatie:doel ?measureConcept
        ] .

        ?signalisationDesign
          a mobiliteit:SignalisatieOntwerp .

        ?signalisationDesign ^relatie:bron [
          a onderdeel:BevatVerkeersteken ;
          relatie:doel ?signalDesign
        ] .

        ?signalDesign
          a mobiliteit:OntwerpVerkeersteken .

        ?signalDesign ^relatie:bron [
          a onderdeel:HeeftOntwerp ;
          relatie:doel ?uri
        ] .

        ?signalisationDesign ^relatie:bron [
          a onderdeel:HeeftBetrokkene ;
          relatie:doel ?ovo
        ] .
      }
    }
    GROUP BY ?unit
    `,
  );

  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(field(row, 'unit'), Number(field(row, 'count')));
  }
  return counts;
}

async function findUnits(endpoint: string, name: string): Promise<Unit[]> {
  const rows = await sparqlSelect(
    endpoint,
    /* sparql */ `
    PREFIX besluit: <http://data.vlaanderen.be/ns/besluit#>
    PREFIX owl: <http://www.w3.org/2002/07/owl#>
    PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
    PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
    PREFIX dct: <http://purl.org/dc/terms/>

    SELECT DISTINCT ?unit ?label (GROUP_CONCAT(DISTINCT STR(?ovo); SEPARATOR=",") as ?ovos) WHERE {
      GRAPH <${PUBLIC_GRAPH}> {
        ?unit a besluit:Bestuurseenheid ;
              ?labelPredicate ?label .
        FILTER(?labelPredicate IN (skos:prefLabel, rdfs:label, dct:title))
        OPTIONAL { ?unit owl:sameAs ?ovo }
        FILTER(CONTAINS(LCASE(STR(?label)), LCASE(${JSON.stringify(escapeString(name))})))
      }
    }
    GROUP BY ?unit ?label
    ORDER BY LCASE(STR(?label))
    `,
  );
  const exact = rows.filter(
    (row) => field(row, 'label').toLowerCase() === name.toLowerCase(),
  );
  const chosen = exact.length > 0 ? exact : rows;
  // A unit can match through several label predicates; keep one row per unit,
  // merging the OVOs collected for each matching label.
  const byUnit = new Map<string, Unit>();
  for (const row of chosen) {
    const uri = field(row, 'unit');
    const ovos = (row['ovos'] ?? '').split(',').filter(Boolean);
    const existing = byUnit.get(uri);
    if (existing) {
      for (const ovo of ovos) {
        if (!existing.ovos.includes(ovo)) existing.ovos.push(ovo);
      }
      continue;
    }
    byUnit.set(uri, { uri, label: field(row, 'label'), ovos });
  }
  return [...byUnit.values()];
}

function printUnits(units: Unit[], counts: Map<string, number>): void {
  const width = Math.max(...units.map((unit) => unit.uri.length));
  for (const unit of units) {
    const designs = counts.has(unit.uri)
      ? `${counts.get(unit.uri)} designs`
      : 'no designs';
    const ovos = unit.ovos.length > 0 ? `  (${unit.ovos.join(', ')})` : '';
    console.log(
      `${unit.uri.padEnd(width)}  ${designs.padEnd(12)}  ${unit.label}${ovos}`,
    );
  }
}

async function resolveUnit(options: Options): Promise<string> {
  if (options.unit !== undefined) return escapeUri(options.unit);
  if (options.name === undefined) {
    fail(
      `Pass --unit or --name to pick the unit the session acts as\n\n${USAGE}`,
    );
  }
  const units = await findUnits(options.endpoint, options.name);
  if (units.length === 0) {
    fail(
      `No besluit:Bestuurseenheid in ${PUBLIC_GRAPH} matches "${options.name}"`,
    );
  }
  const counts = await countDesigns(options.endpoint, units);
  if (units.length > 1) {
    console.error(
      `"${options.name}" matches ${units.length} units, pass --unit with one of:`,
    );
    printUnits(units, counts);
    process.exit(1);
  }
  const unit = units[0]!;
  console.log('Using');
  printUnits([unit], counts);
  return escapeUri(unit.uri);
}

async function seed(options: Options): Promise<void> {
  const unit = await resolveUnit(options);
  const session = escapeUri(
    options.session ?? `${SESSION_PREFIX}${randomUUID()}`,
  );

  await sparqlUpdate(
    options.endpoint,
    /* sparql */ `
    PREFIX ext: <http://mu.semte.ch/vocabularies/ext/>
    PREFIX musession: <http://mu.semte.ch/vocabularies/session/>

    INSERT DATA {
      GRAPH <${SESSIONS_GRAPH}> {
        <${session}>
          a musession:Session ;
          ext:sessionGroup <${unit}> ;
          ext:sessionRole "${escapeString(options.role)}" .
      }
    }
    `,
  );
  console.log(session);
}

async function list(options: Options): Promise<void> {
  const rows = await sparqlSelect(
    options.endpoint,
    /* sparql */ `
    PREFIX ext: <http://mu.semte.ch/vocabularies/ext/>

    SELECT ?session ?unit ?role WHERE {
      GRAPH <${SESSIONS_GRAPH}> {
        ?session ext:sessionGroup ?unit ;
                 ext:sessionRole ?role .
        FILTER(STRSTARTS(STR(?session), "${SESSION_PREFIX}"))
      }
    }
    ORDER BY ?session
    `,
  );
  if (rows.length === 0) {
    console.log('No test sessions seeded.');
    return;
  }
  const width = Math.max(...rows.map((row) => field(row, 'session').length));
  for (const row of rows) {
    console.log(
      `${field(row, 'session').padEnd(width)}  ${field(row, 'role')}  ${field(row, 'unit')}`,
    );
  }
}

async function clean(options: Options): Promise<void> {
  await sparqlUpdate(
    options.endpoint,
    /* sparql */ `
    DELETE {
      GRAPH <${SESSIONS_GRAPH}> { ?session ?predicate ?object . }
    }
    WHERE {
      GRAPH <${SESSIONS_GRAPH}> {
        ?session ?predicate ?object .
        FILTER(STRSTARTS(STR(?session), "${SESSION_PREFIX}"))
      }
    }
    `,
  );
  console.log(`Deleted every session under ${SESSION_PREFIX}.`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.clean) return clean(options);
  if (options.list) return list(options);
  return seed(options);
}

await main();

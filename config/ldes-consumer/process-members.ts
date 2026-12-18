import { DataFactory } from "n3";
import {
  executeDeleteResourcesQuery,
  executeInsertQuery,
} from "../lib/sparql-queries.ts";
import type { Member } from "../lib/types.ts";
import { createHash } from "crypto";

const { namedNode, quad, literal } = DataFactory;

export async function processMembers(
  members: Member[],
) {
  // Only the last version of a resource within this batch has to be applied:
  // its delete removes the previous versions and older members are superseded.
  const lastVersionPerResource = new Map<string, Member>();
  for (const member of members) {
    const muUuid = createHash("sha256").update(member.id.value).digest("hex");
    member.quads.push(quad(member.id, namedNode('http://mu.semte.ch/vocabularies/core/uuid'), literal(muUuid)))
    const baseResourceUri = member.id.value;
    // Delete before set so the map preserves the order of last occurrences.
    lastVersionPerResource.delete(baseResourceUri);
    lastVersionPerResource.set(baseResourceUri, member);
  }

  const resources = Array.from(lastVersionPerResource.keys()).map((uri) =>
    namedNode(uri),
  );
  await executeDeleteResourcesQuery(
    resources,
  );

  await executeInsertQuery(
    Array.from(lastVersionPerResource.values()).flatMap(
      (member) => member.quads,
    ),
  );
}
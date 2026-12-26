import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { toSignedEntity, toTrustMaterial, Verifier } from "@sigstore/verify";
import trustedRoot from "./trusted_root.json" with { type: "json" };

/** Who must have signed a provenance bundle. */
export interface ProvenancePolicy {
  /** Source repository, `owner/name`. */
  repository: string;
  /** Signing workflow, `owner/repo/.github/workflows/<file>.yml`, compared without its `@ref`. */
  workflow?: string;
}

const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";
const FULCIO_OID = [1, 3, 6, 1, 4, 1, 57264, 1];
const BUILD_SIGNER_URI = 9;
const SOURCE_REPOSITORY_URI = 12;
const IN_TOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json";

let verifier: Verifier | undefined;

/** Decodes a Fulcio extension value, a DER UTF8String. */
function decodeUtf8String(value: Buffer): string {
  if (value[0] !== 0x0c || value.length < 2) {
    throw new Error("Invalid certificate extension value");
  }
  let length = value[1]!;
  let offset = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) {
      length = length * 256 + value[offset + i]!;
    }
    offset += count;
  }
  if (offset + length !== value.length) {
    throw new Error("Invalid certificate extension value");
  }
  return value.subarray(offset).toString("utf8");
}

function fulcioExtension(
  oids: { oid?: { id: number[] }; value: Buffer }[],
  last: number,
): string | undefined {
  const match = oids.find(
    ({ oid }) =>
      oid?.id.length === FULCIO_OID.length + 1 &&
      FULCIO_OID.every((part, i) => oid.id[i] === part) &&
      oid.id[FULCIO_OID.length] === last,
  );
  return match && decodeUtf8String(match.value);
}

/**
 * Verifies a Sigstore bundle against the bundled public-good trust root and the policy, and returns
 * the lower-case sha256 digests of the in-toto statement's subjects.
 *
 * @throws if the signature, certificate chain or transparency log entry doesn't verify, the signer
 *   doesn't match the policy, or the bundle attests no sha256 digest.
 */
export function verifyBundle(
  json: unknown,
  policy: ProvenancePolicy,
): string[] {
  const bundle = bundleFromJSON(json);
  verifier ??= new Verifier(toTrustMaterial(TrustedRoot.fromJSON(trustedRoot)));
  const signer = verifier.verify(toSignedEntity(bundle), {
    extensions: { issuer: GITHUB_ACTIONS_ISSUER },
  });
  const oids = signer.identity?.oids ?? [];
  const repository = fulcioExtension(oids, SOURCE_REPOSITORY_URI);
  if (repository !== `https://github.com/${policy.repository}`) {
    throw new Error(
      `Provenance source repository ${repository} is not https://github.com/${policy.repository}`,
    );
  }
  if (policy.workflow !== undefined) {
    const workflow = fulcioExtension(oids, BUILD_SIGNER_URI)?.split("@")[0];
    if (workflow !== `https://github.com/${policy.workflow}`) {
      throw new Error(
        `Provenance signer workflow ${workflow} is not https://github.com/${policy.workflow}`,
      );
    }
  }
  if (bundle.content.$case !== "dsseEnvelope") {
    throw new Error("Provenance bundle has no DSSE envelope");
  }
  const envelope = bundle.content.dsseEnvelope;
  if (envelope.payloadType !== IN_TOTO_PAYLOAD_TYPE) {
    throw new Error(
      `Provenance payload type ${envelope.payloadType} is not ${IN_TOTO_PAYLOAD_TYPE}`,
    );
  }
  const statement = JSON.parse(envelope.payload.toString("utf8")) as {
    subject?: { digest?: { sha256?: unknown } }[];
  };
  const digests = (statement.subject ?? [])
    .map((subject) => subject.digest?.sha256)
    .filter((digest): digest is string => typeof digest === "string")
    .map((digest) => digest.toLowerCase());
  if (digests.length === 0) {
    throw new Error("Provenance bundle attests no sha256 digest");
  }
  return digests;
}

import { useKit } from "./support/link-kit/kit.ts";
import { closingClauses } from "./support/link-kit/closing.ts";
import { envelopeClauses } from "./support/link-kit/envelope.ts";
import { failureClauses } from "./support/link-kit/failures.ts";
import { parityClauses } from "./support/link-kit/parity.ts";
import { protocolClauses } from "./support/link-kit/protocol.ts";
import { redialClauses } from "./support/link-kit/redials.ts";
import { serverClauses } from "./support/link-kit/server.ts";
import { sharedPipeClauses } from "./support/link-kit/shared-pipe.ts";
import { streamClauses } from "./support/link-kit/streams.ts";

// The Link conformance kit: clauses L01 to L38, each with one observable, on every route it
// applies to (local, exec, pipe), driven by a fault pipe and a virtual clock (tests/support).

const kit = useKit();
protocolClauses(kit);
failureClauses(kit);
streamClauses(kit);
envelopeClauses(kit);
parityClauses(kit);
serverClauses(kit);
sharedPipeClauses(kit);
redialClauses(kit);
closingClauses(kit);

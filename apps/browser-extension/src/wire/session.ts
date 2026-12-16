import { ProtocolError } from "./errors.ts";

export interface Envelope {
  body: unknown;
  seq: number;
  session: string;
}

/**
 * The session envelope after `ready`: the session ID on every frame and a
 * sequence that starts at 1 and grows by exactly 1 in each direction.
 */
export class SessionChannel {
  private sent = 0;
  private received = 0;
  readonly session: string;

  constructor(session: string) {
    this.session = session;
  }

  seal(body: unknown): Envelope {
    this.sent += 1;
    return { body, seq: this.sent, session: this.session };
  }

  /** Returns the body, or throws ProtocolError on a wrong session or sequence. */
  open(frame: unknown): unknown {
    if (typeof frame !== "object" || frame === null) {
      throw new ProtocolError("frame is not an object");
    }
    const { body, seq, session } = frame as Partial<Envelope>;
    if (session !== this.session) {
      throw new ProtocolError("wrong session");
    }
    if (seq !== this.received + 1) {
      throw new ProtocolError("sequence is not the next one");
    }
    this.received = seq;
    return body;
  }
}

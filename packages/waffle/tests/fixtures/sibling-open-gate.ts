/** Words of the gate that releases two threads' open loops together, and their two values. */
export const OpenGate = { READY: 0, GO: 1, WORDS: 2 } as const;
export const GateState = { CLOSED: 0, OPEN: 1 } as const;

const prefix = "link step: ";

/** Page side: the runner prints the last of these only when the page fails. */
export function linkStep(name: string): void {
  console.log(`${prefix}${name}`);
}

interface PageRun {
  readonly engine: string;
  opened: boolean;
  step: string | undefined;
}

/**
 * Runner side: the last page step of the browser run in progress. Each requested engine begins
 * a fresh run, and a page only updates the run that opened it, so a failure is never reported
 * with an earlier browser's step.
 */
export class LinkPageSteps {
  #current: PageRun | undefined;
  begin(engine: string): { opened(): void; observe(text: string): void } {
    const run: PageRun = { engine, opened: false, step: undefined };
    this.#current = run;
    return {
      opened() {
        run.opened = true;
      },
      observe(text) {
        if (text.startsWith(prefix)) run.step = text.slice(prefix.length);
      },
    };
  }
  /** The failure report line, or "" when the failure came before any engine began. */
  report(): string {
    const run = this.#current;
    if (!run) return "";
    const step = run.step ?? (run.opened ? "no step reported" : "page not opened");
    return `Last page step: ${run.engine}: ${step}\n`;
  }
}

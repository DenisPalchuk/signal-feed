export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  error(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
}

function writeLog(
  write: (message: string) => void,
  level: "error" | "info" | "warn",
  event: string,
  fields: LogFields = {},
): void {
  write(JSON.stringify({ level, event, ...fields }));
}

export const consoleLogger: Logger = {
  error(event, fields) {
    writeLog((message) => console.error(message), "error", event, fields);
  },
  info(event, fields) {
    writeLog((message) => console.info(message), "info", event, fields);
  },
  warn(event, fields) {
    writeLog((message) => console.warn(message), "warn", event, fields);
  },
};

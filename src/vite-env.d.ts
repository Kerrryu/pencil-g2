/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Where the Pencil backend lives. Defaults to http://localhost:8787. */
  readonly VITE_API_URL?: string;
}

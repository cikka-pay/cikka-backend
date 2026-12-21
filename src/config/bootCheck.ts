// Imported first in server.ts so a bad production environment is reported (all problems at once)
// before any other module (database client, encryption, providers) fails with a single cryptic error.
import "dotenv/config";
import { validateEnvironment } from "./validateEnv";

validateEnvironment();

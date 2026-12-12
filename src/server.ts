import { createApp } from "./app.js";
import { config } from "./config.js";
import { createDatabase } from "./db/database.js";
import { seedDatabaseIfEmpty } from "./seed.js";

async function startServer(): Promise<void> {
  const db = createDatabase();
  try {
    const seeded = await seedDatabaseIfEmpty(db);
    if (seeded) {
      console.log(`Initialized empty database with ${seeded.wallets} wallets and ${seeded.transactions} demo transactions.`);
    }
    const app = createApp(db);
    const host = config.NODE_ENV === "production" ? "0.0.0.0" : null;
    const onListening = () => {
      console.log(`Finance simulator listening on ${host ?? "localhost"}:${config.PORT}`);
    };
    const server = host
      ? app.listen(config.PORT, host, onListening)
      : app.listen(config.PORT, onListening);

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => server.close(() => {
        db.close();
        process.exit(0);
      }));
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

startServer().catch((error: unknown) => {
  console.error("Server startup failed:", error);
  process.exitCode = 1;
});

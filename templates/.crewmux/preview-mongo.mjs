// Throwaway in-memory MongoDB for crewmux live previews (config.yaml → preview.service).
import { MongoMemoryServer } from "mongodb-memory-server";
await MongoMemoryServer.create({ instance: { port: Number(process.argv[2]), ip: "127.0.0.1" } });

import {Router} from "express";

import {authMiddleware} from "../middleware/auth";
import {callback, connectUrl, disconnectDrive, pickerToken} from "./controller";

/** Google Drive sign-in for the website. The Drive tools themselves are MCP tools in ../mcp/drive.ts. */
const router = Router();

router.post("/drive/connect-url", authMiddleware, connectUrl);

router.get("/drive/callback", callback);

router.post("/drive/picker-token", authMiddleware, pickerToken);

router.post("/drive/disconnect", authMiddleware, disconnectDrive);

export default router;

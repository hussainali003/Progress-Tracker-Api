import {Router} from "express";

import {blockAction} from "./actions";

/** The service worker calls this from a notification button with a signed link; no login is involved. */
const router = Router();

router.post("/hooks/block-action", blockAction);

export default router;

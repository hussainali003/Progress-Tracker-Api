import {Router} from "express";

import {commentHook} from "./controller";

/** Hasura's `comment_created` event trigger calls this; it starts the owner's Claude routine. */
const router = Router();

router.post("/hooks/comment", commentHook);

export default router;

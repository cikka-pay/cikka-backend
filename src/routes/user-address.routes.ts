import { Router } from "express";
import {
  getUserAddress,
  saveUserAddress,
  deleteUserAddress,
} from "../controllers/user-address.controller";
import { requireUserAuth } from "../middleware/auth.middleware";

const router = Router();

// Every address route requires the user's JWT; queries are scoped to that user.
router.use(requireUserAuth);

// GET all addresses / default address
router.get("/", getUserAddress);
router.get("/address", getUserAddress);
router.get("/addresses", getUserAddress);

// POST save / create address
router.post("/", saveUserAddress);
router.post("/address", saveUserAddress);
router.post("/addresses", saveUserAddress);

// DELETE address by ID
router.delete("/:id", deleteUserAddress);
router.delete("/addresses/:id", deleteUserAddress);

export default router;

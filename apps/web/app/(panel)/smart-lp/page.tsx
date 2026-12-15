import { redirect } from "next/navigation";

/** Removed from the panel (user's request): old links land on Pools. */
export default function Removed() {
  redirect("/pools");
}

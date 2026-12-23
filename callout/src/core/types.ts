export interface Place { lat: number; lng: number }

export interface Tech {
  id: string;
  name: string;
  /** What this person may be sent to, lower case. */
  skills: string[];
  zip: string;
  home: Place;
  /** Minutes after midnight. */
  start: number;
  end: number;
  /** Not working today any more. */
  out?: boolean;
}

export type Priority = "urgent" | "normal" | "flexible";
export type Status = "open" | "working" | "done" | "canceled";

export interface Job {
  id: string;
  customer: string;
  phone: string;
  zip: string;
  /** Missing until the ZIP code is known, and such a job can't be placed. */
  place?: Place;
  type: string;
  skill: string;
  priority: Priority;
  /** The arrival window promised to the customer. */
  from: number;
  to: number;
  minutes: number;
  /** Years, for the equipment the job is about. */
  age?: number;
  notes: string;
  status: Status;
  began?: number;
  ended?: number;
  /** The technician the customer already knows, such as whoever sold the work. */
  knows?: string;
  /** The dispatcher chose this technician, so the planner leaves it there. */
  pinned?: boolean;
}

/** One finished job from the shop's records. */
export interface Past { tech: string; type: string; sold: boolean; amount: number; age?: number }

/** What the shop's time is worth, in dollars. */
export interface Rates { driveHour: number; lateHour: number; overtimeHour: number; milesPerHour: number }

export interface Day {
  shop: string;
  /** The made-up shop the app opens with. */
  sample?: boolean;
  techs: Tech[];
  jobs: Job[];
  history: Past[];
  rates: Rates;
  /** Technician id to job ids, in the order they will be done. */
  routes: Record<string, string[]>;
  /** Minutes after midnight, or "clock" to follow the computer's. */
  now: number | "clock";
}

export const RATES: Rates = { driveHour: 60, lateHour: 150, overtimeHour: 90, milesPerHour: 30 };

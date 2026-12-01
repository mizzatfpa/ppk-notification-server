import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildAslabAnalytics,
  buildAslabRoster,
} from "../src/aslabAnalyticsRules.js";

const session = (id, overrides = {}) => ({
  id,
  classId: "class-a",
  courseName: "Praktikum Sistem Terdistribusi",
  groupName: "A",
  labId: "lab-a",
  startsAt: "2026-11-26T09:00:00.000Z",
  endsAt: "2026-11-26T11:00:00.000Z",
  participantIds: ["s1", "s2", "s3"],
  assistantIds: ["asprak-1"],
  status: "closed",
  ...overrides,
});

describe("buildAslabRoster (#85)", () => {
  it("menghitung tepat waktu, terlambat, izin, dan absen", () => {
    const result = buildAslabRoster({
      session: session("session-a"),
      attendees: [
        {
          studentId: "s1",
          studentName: "Ayu",
          checkedInAt: "2026-11-26T09:05:00.000Z",
        },
        {
          studentId: "s2",
          studentName: "Budi",
          checkedInAt: "2026-11-26T09:20:00.000Z",
        },
      ],
      leaves: [
        { studentId: "s3", studentName: "Siti", status: "approved", reason: "Sakit" },
      ],
    });

    assert.deepEqual(result.summary, {
      total: 3,
      presentCount: 2,
      ontimeCount: 1,
      lateCount: 1,
      excusedCount: 1,
      absentCount: 0,
    });
    assert.equal(result.entries.find((e) => e.studentId === "s2").minutesLate, 5);
    assert.equal(result.entries.find((e) => e.studentId === "s3").status, "excused");
  });

  it("izin ditolak tidak mengubah presensi yang sudah tercatat", () => {
    const result = buildAslabRoster({
      session: session("session-a"),
      attendees: [
        {
          studentId: "s1",
          studentName: "Ayu",
          checkedInAt: "2026-11-26T09:05:00.000Z",
        },
      ],
      leaves: [{ studentId: "s1", status: "rejected" }],
    });
    assert.equal(result.entries[0].status, "present");
  });
});

describe("buildAslabAnalytics (#85)", () => {
  it("mengelompokkan per lab, merangkum asprak, dan membuat tren", () => {
    const result = buildAslabAnalytics({
      sessions: [
        session("a"),
        session("b", {
          id: "b",
          labId: "lab-b",
          startsAt: "2026-11-27T09:00:00.000Z",
          assistantIds: ["asprak-2"],
          participantIds: ["s4"],
        }),
      ],
      attendance: [
        {
          sessionId: "a",
          studentId: "s1",
          studentName: "Ayu",
          checkedInAt: "2026-11-26T09:05:00.000Z",
        },
      ],
      leaves: [],
      labs: [
        { id: "lab-a", name: "Lab A", building: "Gedung B" },
        { id: "lab-b", name: "Lab B", building: "Gedung C" },
      ],
      classes: [
        {
          id: "class-a",
          labId: "lab-a",
          assistantIds: ["asprak-3"],
          participantIds: ["s1", "s2", "s3"],
        },
      ],
      range: {
        start: "2026-11-23T00:00:00.000Z",
        end: "2026-11-30T00:00:00.000Z",
      },
    });

    assert.equal(result.totals.sessions, 2);
    assert.equal(result.totals.ontime, 1);
    assert.equal(result.totals.absent, 3);
    assert.deepEqual(result.labs.map((lab) => lab.labId), ["lab-a", "lab-b"]);
    assert.deepEqual(result.labs[0].assistantIds.sort(), [
      "asprak-1",
      "asprak-3",
    ]);
    assert.deepEqual(result.labs[0].studentPreview, ["Ayu"]);
    assert.equal(result.trend.length, 2);
    assert.equal(result.trend[0].day, "2026-11-26");
  });

  it("tidak menghitung sesi dibatalkan atau terlewat dalam rekap", () => {
    const result = buildAslabAnalytics({
      sessions: ["missed", "cancelled"].map((status) =>
        session(status, { id: status, status, participantIds: ["s1"] }),
      ),
      attendance: [],
      leaves: [],
      labs: [{ id: "lab-a", name: "Lab A" }],
      classes: [],
      range: {
        start: "2026-11-23T00:00:00.000Z",
        end: "2026-11-30T00:00:00.000Z",
      },
    });
    assert.equal(result.totals.absent, 0);
    assert.equal(result.labs[0].totals.absent, 0);
    assert.equal(result.labs[0].sessions.length, 2);
  });
});

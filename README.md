# PSY Residency Scheduler

A posting planner for the NHG Psychiatry Residency Programme.

## Getting started

With Docker Desktop running, start both services from the repository root:

```sh
docker compose up --build
```

- Frontend: [http://localhost:5173](http://localhost:5173)
- Backend health: [http://localhost:8000/api/health](http://localhost:8000/api/health)

To stop both services, run this from another terminal in the repository root:

```sh
docker compose down
```

## Tech stack

| Area | Technology |
| --- | --- |
| Frontend | React + TypeScript + Vite |
| UI and styling | Tailwind CSS + custom CSS |
| Backend | Python + FastAPI |
| Scheduling engine | Google OR-Tools (CP-SAT) |
| Draft progress and controls | Upstash Redis |
| Authentication | Password-based authentication with signed session cookies |
| Browser storage | IndexedDB |
| Frontend hosting | Vercel |

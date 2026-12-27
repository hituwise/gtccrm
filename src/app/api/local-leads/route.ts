import { GET as v1Get, POST as v1Post } from '../v1/local-leads/route';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return v1Get(request);
}

export async function POST(request: Request) {
  return v1Post(request);
}

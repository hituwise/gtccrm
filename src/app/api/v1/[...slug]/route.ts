import { NextResponse } from 'next/server';

function notFoundJson(request: Request) {
  const path = new URL(request.url).pathname;
  return NextResponse.json({ error: 'not_found', path }, { status: 404 });
}

export async function GET(request: Request) {
  return notFoundJson(request);
}
export async function POST(request: Request) {
  return notFoundJson(request);
}
export async function PUT(request: Request) {
  return notFoundJson(request);
}
export async function PATCH(request: Request) {
  return notFoundJson(request);
}
export async function DELETE(request: Request) {
  return notFoundJson(request);
}

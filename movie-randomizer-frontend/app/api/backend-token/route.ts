import { createHmac } from "node:crypto"
import { auth } from "@/auth"

// Hands the signed-in user a short-lived token that proves to the FilmDice API
// (on Render) who they are. The API checks it before reading or changing a
// signed-in user's data. API_TOKEN_SECRET must be set to the same value on
// Vercel and Render. Anonymous visitors don't need a token.

export const dynamic = "force-dynamic"

const TOKEN_LIFETIME_SECONDS = 15 * 60
const NO_STORE = { "Cache-Control": "no-store" }

const b64url = (data: string | Buffer) => Buffer.from(data).toString("base64url")

export async function GET() {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) {
    return Response.json({ token: null }, { status: 401, headers: NO_STORE })
  }

  const secret = process.env.API_TOKEN_SECRET
  if (!secret) {
    console.error("API_TOKEN_SECRET is not set; signed-in users can't reach their data")
    return Response.json({ token: null }, { status: 500, headers: NO_STORE })
  }

  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const payload = b64url(JSON.stringify({
    sub: userId,
    aud: "filmdice-api",
    iat: now,
    exp: now + TOKEN_LIFETIME_SECONDS,
  }))
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url")

  return Response.json(
    { token: `${header}.${payload}.${signature}`, expiresIn: TOKEN_LIFETIME_SECONDS },
    { headers: NO_STORE },
  )
}

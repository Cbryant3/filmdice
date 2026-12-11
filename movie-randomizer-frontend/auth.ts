import NextAuth from "next-auth"
import Google from "next-auth/providers/google"

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [Google],
  callbacks: {
    // Without a database adapter, Auth.js gives every sign-in a brand-new
    // random user id, so each device (and each sign-in) looked like a new
    // user. Use the Google account's own id instead, which never changes.
    jwt({ token, account }) {
      if (account?.provider === "google" && account.providerAccountId) {
        token.sub = `google:${account.providerAccountId}`
      }
      return token
    },
    session({ session, token }) {
      if (token.sub) session.user.id = token.sub
      return session
    },
  },
})

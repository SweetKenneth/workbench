import { Sparkles } from "lucide-react";

const Index = () => (
  <main className="flex min-h-screen items-center justify-center px-6">
    <section className="max-w-md text-center">
      <div className="mx-auto mb-6 flex h-14 w-14 items-center justify-center rounded-2xl bg-accent text-accent-foreground">
        <Sparkles aria-hidden="true" />
      </div>
      <h1 className="text-4xl font-bold tracking-tight">{"{{NAME}}"}</h1>
      <p className="mt-4 text-lg text-muted-foreground">
        A blank page, ready for whatever you describe next.
      </p>
    </section>
  </main>
);

export default Index;

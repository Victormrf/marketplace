/** Shown on every page when NEXT_PUBLIC_DEMO_NOTICE=true; off by default. */
export default function DemoNotice() {
  if (process.env.NEXT_PUBLIC_DEMO_NOTICE !== "true") {
    return null;
  }

  return (
    <aside
      lang="pt-BR"
      aria-label="Aviso de demonstração"
      className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-sm text-amber-900"
    >
      Projeto de demonstração: os pagamentos são simulados e nenhum valor é
      cobrado.
    </aside>
  );
}

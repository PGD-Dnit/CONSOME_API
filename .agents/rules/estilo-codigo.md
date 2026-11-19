---
trigger: always_on
---
# Diretrizes de Estilo de Código (Padrão Humano / Corporativo)

- Nunca utilize emojis em chamadas `console.log`, `console.info`, `console.warn`, `console.error` ou dentro de comentários de código. Utilize prefixos sóbrios entre colchetes, como `[db]`, `[auth]`, `[sync]`, `[arcgis]`.
- Não escreva comentários conversacionais na 2ª pessoa (ex.: "seu proxy", "substitua pelo nome da sua tabela") nem comentários narrando o que a linha de código seguinte já diz de forma óbvia.
- Não utilize banners decorativos (`/* ========================= */`), listas de checkmarks no cabeçalho de arquivos ou numeração artificial de passos (`// 1º PASSO:`, `// 1.1`, `// 5.1`).
- Comente apenas decisões de domínio ou regras de negócio não triviais, de forma curta e direta.
- Mantenha funções coesas e reaproveite utilitários de `lib/common.js` em vez de duplicar lógica entre arquivos de rota.

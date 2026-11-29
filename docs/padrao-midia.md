# Padrão de mídia do TalkGlobal

O orçamento é de **300 MB decimais** para os arquivos versionados presentes no checkout. O predeploy verifica o limite. O artefato da Vercel deve ser medido também, pois inclui funções e dependências que não aparecem nessa soma.

## Imagens

- Guarde os originais de edição fora da árvore pública. Publique WebP para imagens da página, AVIF quando a compatibilidade estiver validada e JPEG de alta qualidade para compartilhamento quando necessário.
- Preserve dimensão, enquadramento, perfil de cor e transparência relevante. Em mangá, confira detalhes em escala de leitura e páginas claras e escuras. Mantenha o original quando o ganho for pequeno ou a perda perceptível.
- Ao substituir um arquivo, atualize HTML, CSS, JS, dados, scripts geradores e metadados sociais. Mantenha um redirecionamento permanente do URL público anterior quando ele puder ter sido compartilhado. Reutilize um caminho canônico para arquivos idênticos.

## Vídeos

- Use MP4 com H.264 e áudio compatível. Preserve duração, resolução, proporção, orientação e sincronização. Habilite início rápido; mantenha a faixa de áudio original quando viável.
- Compare o vídeo otimizado e o original no celular e no desktop. Valide início, busca e final. Aceite o arquivo menor somente depois de conferir a qualidade.

## Antes de publicar

- Rode npm run predeploy:prod e node --test --test-concurrency=1 tests/*.test.mjs.
- Confira as referências locais, URLs antigas, metadados e os leitores de episódio. Valide o build isolado nas duas larguras de tela e teste os fluxos de checkout e entrega sem comprar.
- Confira o peso do artefato e preserve uma versão de produção saudável como recuperação.

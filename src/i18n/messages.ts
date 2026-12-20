import { z } from "zod";

/**
 * System messages the Hub writes for a person, in the locale the trigger asked for.
 *
 * A message is never assembled from a raw failure reason or a model-authored summary:
 * every sentence a person reads comes from this catalog, so a new locale is one more
 * entry and no product code carries text.
 */

/** Locales the Hub ships system messages in. `en` is the default and the fallback. */
export const SUPPORTED_LOCALES = ["en", "pt-BR"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/** Values a message may interpolate. Every entry reads the names it declares. */
export type MessageParams = Readonly<Record<string, string | number>>;

/**
 * The keys and the text of one locale.
 *
 * Keys are the stable contract; a locale that lacks one is a compile error, not a
 * runtime surprise.
 */
export interface MessageCatalog {
  "failure.timeout": (params: MessageParams) => string;
  "failure.idle": (params: MessageParams) => string;
  "failure.machine": (params: MessageParams) => string;
  "failure.unknown": (params: MessageParams) => string;
  /** The agent session ended on its own, with no answer posted. */
  "failure.interrupted": (params: MessageParams) => string;
  /** The run closed as failed and never posted an answer to the thread. */
  "failure.noAnswer": (params: MessageParams) => string;
  "failure.details.show": (params: MessageParams) => string;
  "failure.details.hide": (params: MessageParams) => string;
  "failure.mcpUnreachable": (params: MessageParams) => string;
  "failure.mcpMissingTools": (params: MessageParams) => string;
  "failure.mcpUnsetEnv": (params: MessageParams) => string;
  "failure.mcpHeader": (params: MessageParams) => string;
  "failure.mcpUnsupported": (params: MessageParams) => string;
  /** The connected machine does not advertise that it can withhold tools. */
  "failure.deniedToolsUnsupported": (params: MessageParams) => string;
  /** The selected provider has no way to withhold the tools this trigger names. */
  "failure.deniedToolsProvider": (params: MessageParams) => string;
  "failure.githubRepositoryAccess": (params: MessageParams) => string;
  "failure.githubAccess": (params: MessageParams) => string;
  "outbound.tooLong": (params: MessageParams) => string;
  "outbound.tooManyParagraphs": (params: MessageParams) => string;
  "outbound.narration": (params: MessageParams) => string;
  "outbound.wrongLanguage": (params: MessageParams) => string;
  "outbound.fileLinkOutside": (params: MessageParams) => string;
  "outbound.invalidMention": (params: MessageParams) => string;
  "outbound.rawUserId": (params: MessageParams) => string;
  /** Line replacing a button card after someone clicks one of its buttons. */
  "choice.chosen": (params: MessageParams) => string;
  /** Heading of the collapsed technical block on a confirmation card. */
  "elicitation.details": (params: MessageParams) => string;
  /** Button that opens that block. */
  "elicitation.showDetails": (params: MessageParams) => string;
  /** Button that closes it again. */
  "elicitation.hideDetails": (params: MessageParams) => string;
  /** Tool server line inside the technical block. */
  "elicitation.server": (params: MessageParams) => string;
  /** Tool line inside the technical block. */
  "elicitation.tool": (params: MessageParams) => string;
  /** Button that lets the MCP call continue. */
  "elicitation.allow": (params: MessageParams) => string;
  /** Button that ends the MCP call. */
  "elicitation.decline": (params: MessageParams) => string;
  /** Line replacing the buttons after the person released the call. */
  "elicitation.allowed": (params: MessageParams) => string;
  /** Line replacing the buttons after the person refused the call. */
  "elicitation.refused": (params: MessageParams) => string;
  /** Line replacing the buttons when the deadline passed. */
  "elicitation.expired": (params: MessageParams) => string;
  "elicitation.closed": (params: MessageParams) => string;
  "elicitation.alreadyAnswered": (params: MessageParams) => string;
  /** Line replacing the buttons when the daemon dropped the call behind the card. */
  "elicitation.abandoned": (params: MessageParams) => string;
  /** Answer to a click from someone the trigger did not allow. */
  "elicitation.notApprover": (params: MessageParams) => string;
  /** Card shown instead of a confirmation the buttons cannot fill. */
  "elicitation.requiredFields": (params: MessageParams) => string;
  /** State line the Hub appends to a final reply from configured structured fields. */
  "contract.stateLine": (params: MessageParams) => string;
  /** Agent-facing guidance when a final reply is missing configured fields. */
  "contract.missingFields": (params: MessageParams) => string;
  "contract.invalidState": (params: MessageParams) => string;
  /** Agent-facing refusal when a thread guard matched before a reply. */
  "reply.guard": (params: MessageParams) => string;
  "trigger.pattern.label": (params: MessageParams) => string;
  "trigger.pattern.locked": (params: MessageParams) => string;
  "trigger.pattern.modeAll": (params: MessageParams) => string;
  "trigger.pattern.modeAny": (params: MessageParams) => string;
  "trigger.pattern.descriptionAll": (params: MessageParams) => string;
  "trigger.pattern.descriptionAny": (params: MessageParams) => string;
  "trigger.locale.label": (params: MessageParams) => string;
  "trigger.locale.description": (params: MessageParams) => string;
  "trigger.locale.default": (params: MessageParams) => string;
  "trigger.locale.en": (params: MessageParams) => string;
  "trigger.locale.pt": (params: MessageParams) => string;
  "trigger.outputs.title": (params: MessageParams) => string;
  "trigger.outputs.description": (params: MessageParams) => string;
  "trigger.outputs.type": (params: MessageParams) => string;
  "trigger.outputs.max": (params: MessageParams) => string;
  "trigger.outputs.required": (params: MessageParams) => string;
  "trigger.outputs.requiredDescription": (params: MessageParams) => string;
  "trigger.outputs.add": (params: MessageParams) => string;
  "trigger.outputs.remove": (params: MessageParams) => string;
  "trigger.groups.label": (params: MessageParams) => string;
  "trigger.groups.description": (params: MessageParams) => string;
  "trigger.audience.label": (params: MessageParams) => string;
  "trigger.audience.description": (params: MessageParams) => string;
  "trigger.audience.everyone": (params: MessageParams) => string;
  "trigger.audience.specific": (params: MessageParams) => string;
  "trigger.audience.users": (params: MessageParams) => string;
  "trigger.audience.usersDescription": (params: MessageParams) => string;
  "trigger.audience.empty": (params: MessageParams) => string;
  "trigger.connection.optional": (params: MessageParams) => string;
  "trigger.connection.organizationBot": (params: MessageParams) => string;
  /** Agent-facing note: nobody is watching this chat, so a question tool cannot be answered. */
  "agent.question.unattended": (params: MessageParams) => string;
  /** Agent-facing note: the next message in a continued conversation resumes this agent. */
  "agent.question.resumes": (params: MessageParams) => string;
  /** A whole number of seconds, already chosen by the caller. */
  "duration.seconds": (params: MessageParams) => string;
  /** A whole number of minutes, already chosen by the caller. */
  "duration.minutes": (params: MessageParams) => string;
  /** Automatic card rows, one per kind of action. `count` is how many in a row. */
  "progress.shell": (params: MessageParams) => string;
  "progress.read": (params: MessageParams) => string;
  "progress.search": (params: MessageParams) => string;
  "progress.edit": (params: MessageParams) => string;
  "progress.web": (params: MessageParams) => string;
  "progress.other": (params: MessageParams) => string;
  /** `server` is the MCP server the call went to. */
  "progress.mcp": (params: MessageParams) => string;
  /** Detail of the automatic row once it closes. `duration` is already short. */
  "progress.summary": (params: MessageParams) => string;
  /** Agent-facing steer sent once before the hard deadline. `remaining` is already formatted. */
  "agent.deadline.warning": (params: MessageParams) => string;
}

export type MessageKey = keyof MessageCatalog;

/**
 * A locale value the schema accepts.
 *
 * Unknown values are refused here, with the accepted list, instead of reaching the
 * catalog and quietly falling back.
 */
export const LocaleSchema = z.enum(SUPPORTED_LOCALES, {
  error: "locale must be en or pt-BR",
});

export const en: MessageCatalog = {
  "failure.timeout": () => "I ran out of time and stopped. The case is still open in this thread.",
  "failure.idle": () =>
    "I stopped after waiting too long without a reply. Mention me again to continue.",
  "failure.machine": () => "I could not start because the machine that runs me is offline.",
  "failure.unknown": () =>
    "I hit a problem and stopped before finishing. Reply in this thread and I'll try again.",
  "failure.interrupted": () =>
    "My session ended before I could answer. Mention me again in this thread and I'll start over.",
  "failure.noAnswer": () =>
    "I could not finish this one and have no answer to give. Mention me again in this thread to try again.",
  "failure.details.show": () => "Technical details",
  "failure.details.hide": () => "Hide details",
  "failure.mcpUnreachable": (params) =>
    `I could not start: the tool server \`${text(params, "server")}\` did not respond. Nobody needs to repeat the request: tell whoever looks after that server.`,
  "failure.mcpMissingTools": (params) =>
    `I could not start: the tool server \`${text(params, "server")}\` is missing the tools ${text(params, "tools")}. Nobody needs to repeat the request: tell whoever looks after that server.`,
  "failure.mcpUnsetEnv": (params) =>
    `I could not start: the tool server \`${text(params, "server")}\` needs the environment variable \`${text(params, "name")}\`, and this run does not have it. Nobody needs to repeat the request: tell whoever looks after that server.`,
  "failure.mcpHeader": (params) =>
    `I could not start: the tool server \`${text(params, "server")}\` has a value the Hub cannot resolve. Nobody needs to repeat the request: tell whoever looks after that server.`,
  "failure.mcpUnsupported": (params) =>
    `I could not start: this machine cannot check the tool server \`${text(params, "server")}\`. Nobody needs to repeat the request: tell whoever looks after that machine.`,
  "failure.deniedToolsUnsupported": () =>
    "I could not start: this machine cannot withhold tools, and this trigger withholds some. Nobody needs to repeat the request: tell whoever looks after that machine.",
  "failure.deniedToolsProvider": (params) =>
    `I could not start: the provider \`${text(params, "provider")}\` cannot withhold tools, and this trigger withholds some. Nobody needs to repeat the request: tell whoever looks after that machine.`,
  "failure.githubRepositoryAccess": (params) =>
    `I could not get GitHub access for ${text(params, "repository")}${text(params, "status")}. Nobody needs to repeat the request: tell whoever looks after the Hub.`,
  "failure.githubAccess": (params) =>
    `I could not get GitHub access for this run's repositories${text(params, "status")}. Nobody needs to repeat the request: tell whoever looks after the Hub.`,
  "outbound.tooLong": (params) =>
    `Your reply is too long (${text(params, "chars")} characters). Rewrite it in English, directly, in at most ${text(params, "max")} characters.`,
  "outbound.tooManyParagraphs": (params) =>
    `Your reply has ${text(params, "paragraphs")} paragraphs. Rewrite it in at most ${text(params, "max")} short paragraphs, in English.`,
  "outbound.narration": (params) =>
    `Do not narrate the execution with "${text(params, "marker")}". Write only the answer to the person, in English.`,
  "outbound.wrongLanguage": () => "Reply in English, without narrating the steps of the execution.",
  "outbound.fileLinkOutside": (params) =>
    `The link ${text(params, "link")} is not a local attachment. Use only files from ${text(params, "dir")}… or remove the link.`,
  "outbound.invalidMention": (params) =>
    `The mention ${text(params, "mention")} is not a Slack id. Use <@U123456789> with the real id, or just the person's name.`,
  "outbound.rawUserId": (params) =>
    `The id ${text(params, "id")} is loose in the text. Use the person's name or the mention <@${text(params, "id")}>.`,
  "choice.chosen": (params) => `${text(params, "user")} chose "${text(params, "choice")}"`,
  "elicitation.details": () => "Technical details",
  "elicitation.showDetails": () => "Technical details",
  "elicitation.hideDetails": () => "Hide details",
  "elicitation.server": (params) => `Tool server: ${text(params, "server")}`,
  "elicitation.tool": (params) => `Tool: ${text(params, "tool")}`,
  "elicitation.allow": () => "Release",
  "elicitation.decline": () => "Refuse",
  "elicitation.allowed": (params) => `${text(params, "user")} released it`,
  "elicitation.refused": (params) => `${text(params, "user")} refused it`,
  "elicitation.expired": () => "Expired without an answer",
  "elicitation.closed": () =>
    "This request is no longer open: the call behind it ended or expired, and nothing was done. Ask again in the thread.",
  "elicitation.alreadyAnswered": () => "This request was already answered.",
  "elicitation.abandoned": () => "The call behind this request ended; nothing was done",
  "elicitation.notApprover": (params) =>
    `Only ${text(params, "approvers")} can answer this request.`,
  "elicitation.requiredFields": (params) =>
    `This request needs ${text(params, "fields")}, and a button cannot fill that in. It was refused.`,

  "contract.stateLine": (params) =>
    `State: ${String(params["state"] ?? "")}. Pull requests: ${String(params["links"] ?? "")}. Evidence: ${String(params["evidence"] ?? "")}.`,
  "contract.missingFields": (params) =>
    `The final reply is missing ${String(params["fields"] ?? "")}. Add them and call final_reply again.`,
  "contract.invalidState": (params) =>
    `State must be one of ${String(params["states"] ?? "")}. Rewrite the final reply.`,
  "reply.guard": () =>
    "A newer message in the thread matched the configured condition. The reply was not sent and the execution ended.",
  "trigger.pattern.label": () => "Patterns",
  "trigger.pattern.locked": () => "This pattern stays in the YAML. The form leaves it unchanged.",
  "trigger.pattern.modeAll": () => "Every line",
  "trigger.pattern.modeAny": () => "Any line",
  "trigger.pattern.descriptionAll": () =>
    "One item per line. A line is literal text. Start a line with regex: to use a regular expression. Every line has to match. Leave empty to match any message.",
  "trigger.pattern.descriptionAny": () =>
    "One term per line. The message matches when it contains any term.",
  "trigger.locale.label": () => "Locale",
  "trigger.locale.description": () =>
    "Language of the system messages this automation posts. Default is English.",
  "trigger.locale.default": () => "Default",
  "trigger.locale.en": () => "English",
  "trigger.locale.pt": () => "Português (Brasil)",
  "trigger.outputs.title": () => "Outputs",
  "trigger.outputs.description": () =>
    "What this run may post. Leave the maximum empty for no limit.",
  "trigger.outputs.type": () => "Output",
  "trigger.outputs.max": () => "Maximum",
  "trigger.outputs.required": () => "Required",
  "trigger.outputs.requiredDescription": () => "The run fails when this output is missing.",
  "trigger.outputs.add": () => "Add output",
  "trigger.outputs.remove": () => "Remove output",
  "trigger.groups.label": () => "Groups",
  "trigger.groups.description": () =>
    "Comma-separated chat ids. Leave empty to include every group.",
  "trigger.audience.label": () => "Audience",
  "trigger.audience.description": () => "Everyone the connection can see, or a named list.",
  "trigger.audience.everyone": () => "Everyone",
  "trigger.audience.specific": () => "Specific people",
  "trigger.audience.users": () => "User IDs",
  "trigger.audience.usersDescription": () => "Comma-separated provider user IDs.",
  "trigger.audience.empty": () => "Name at least one user ID, or let everyone trigger it.",
  "trigger.connection.optional": () => "Leave empty to use the organization's bot.",
  "trigger.connection.organizationBot": () => "Organization bot",
  "agent.question.unattended": () =>
    "Nobody is watching this agent's chat, so the interactive question tool is unavailable. If you need a decision or a clarification, send it with the Hub reply tool in the conversation that started this run, then end your turn and wait.",
  "agent.question.resumes": () =>
    "When this trigger continues the conversation, the next message there resumes this same agent.",
  "duration.seconds": (params) => counted(params, "second", "seconds"),
  "duration.minutes": (params) => counted(params, "minute", "minutes"),
  "progress.shell": (params) => repeated(params, "Running a command", "Running commands"),
  "progress.read": (params) => repeated(params, "Reading a file", "Reading files"),
  "progress.search": (params) => repeated(params, "Searching the code", "Searching the code"),
  "progress.edit": (params) => repeated(params, "Editing a file", "Editing files"),
  "progress.web": (params) => repeated(params, "Checking the web", "Checking the web"),
  "progress.other": (params) => repeated(params, "Working…", "Working…"),
  "progress.mcp": (params) =>
    repeated(params, `Querying ${text(params, "server")}`, `Querying ${text(params, "server")}`),
  "progress.summary": (params) =>
    `${counted(params, "action", "actions")} · ${text(params, "duration")}`,
  "agent.deadline.warning": (params) =>
    `Time left: ${text(params, "remaining")}. Deliver what you already have before this run is stopped: open a draft pull request, or reply with the current state and the path of the work, then end your turn.`,
};

export const ptBR: MessageCatalog = {
  "failure.timeout": () =>
    "Não terminei a tempo e parei por aqui. O caso continua aberto nesta thread.",
  "failure.idle": () =>
    "Fiquei sem resposta por muito tempo e parei. Me marque de novo para continuar.",
  "failure.machine": () =>
    "Não consegui começar agora porque a máquina que me roda está fora. Avise quem cuida do Hub.",
  "failure.unknown": () =>
    "Tive um problema e parei antes de terminar. Responda nesta thread para eu tentar de novo.",
  "failure.interrupted": () =>
    "Minha sessão acabou antes de eu conseguir responder. Me marque de novo nesta thread que eu recomeço.",
  "failure.noAnswer": () =>
    "Não consegui concluir este chamado e não tenho uma resposta para dar. Me marque de novo nesta thread para eu tentar outra vez.",
  "failure.details.show": () => "Detalhe técnico",
  "failure.details.hide": () => "Ocultar detalhe",
  "failure.mcpUnreachable": (params) =>
    `Não consegui começar: o servidor de ferramentas \`${text(params, "server")}\` não respondeu. Ninguém precisa repetir o pedido: avise quem cuida do servidor.`,
  "failure.mcpMissingTools": (params) =>
    `Não consegui começar: faltam as ferramentas ${text(params, "tools")} no servidor de ferramentas \`${text(params, "server")}\`. Ninguém precisa repetir o pedido: avise quem cuida do servidor.`,
  "failure.mcpUnsetEnv": (params) =>
    `Não consegui começar: o servidor de ferramentas \`${text(params, "server")}\` precisa da variável \`${text(params, "name")}\`, e ela não está no ambiente desta execução. Ninguém precisa repetir o pedido: avise quem cuida do servidor.`,
  "failure.mcpHeader": (params) =>
    `Não consegui começar: o servidor de ferramentas \`${text(params, "server")}\` tem um valor que o Hub não consegue resolver. Ninguém precisa repetir o pedido: avise quem cuida do servidor.`,
  "failure.mcpUnsupported": (params) =>
    `Não consegui começar: esta máquina não confere o servidor de ferramentas \`${text(params, "server")}\`. Ninguém precisa repetir o pedido: avise quem cuida da máquina.`,
  "failure.deniedToolsUnsupported": () =>
    "Não consegui começar: esta máquina não consegue negar ferramentas, e este gatilho nega algumas. Ninguém precisa repetir o pedido: avise quem cuida da máquina.",
  "failure.deniedToolsProvider": (params) =>
    `Não consegui começar: o provedor \`${text(params, "provider")}\` não consegue negar ferramentas, e este gatilho nega algumas. Ninguém precisa repetir o pedido: avise quem cuida da máquina.`,
  "failure.githubRepositoryAccess": (params) =>
    `Não consegui acesso ao GitHub para o repositório ${text(params, "repository")}${text(params, "status")}. Ninguém precisa repetir o pedido: avise quem cuida do Hub.`,
  "failure.githubAccess": (params) =>
    `Não consegui acesso ao GitHub para os repositórios deste pedido${text(params, "status")}. Ninguém precisa repetir o pedido: avise quem cuida do Hub.`,
  "outbound.tooLong": (params) =>
    `Resposta longa demais (${text(params, "chars")} caracteres). Reescreva em português, direto, com no máximo ${text(params, "max")} caracteres.`,
  "outbound.tooManyParagraphs": (params) =>
    `Resposta com ${text(params, "paragraphs")} parágrafos. Reescreva em no máximo ${text(params, "max")} parágrafos curtos, em português.`,
  "outbound.narration": (params) =>
    `Não narre a execução com "${text(params, "marker")}". Escreva em português só a resposta para a pessoa.`,
  "outbound.wrongLanguage": () =>
    "Resposta em inglês. Reescreva em português, sem narrar passos da execução.",
  "outbound.fileLinkOutside": (params) =>
    `O link ${text(params, "link")} não é um anexo local. Use só arquivos de ${text(params, "dir")}… ou remova o link.`,
  "outbound.invalidMention": (params) =>
    `A menção ${text(params, "mention")} não é um id do Slack. Use <@U123456789> com o id real, ou só o nome da pessoa.`,
  "outbound.rawUserId": (params) =>
    `O id ${text(params, "id")} está solto no texto. Use o nome da pessoa ou a menção <@${text(params, "id")}>.`,
  "choice.chosen": (params) => `${text(params, "user")} escolheu "${text(params, "choice")}"`,
  "elicitation.details": () => "Detalhes técnicos",
  "elicitation.showDetails": () => "Detalhes técnicos",
  "elicitation.hideDetails": () => "Ocultar detalhes",
  "elicitation.server": (params) => `Servidor de ferramentas: ${text(params, "server")}`,
  "elicitation.tool": (params) => `Ferramenta: ${text(params, "tool")}`,
  "elicitation.allow": () => "Liberar",
  "elicitation.decline": () => "Recusar",
  "elicitation.allowed": (params) => `${text(params, "user")} liberou`,
  "elicitation.refused": (params) => `${text(params, "user")} recusou`,
  "elicitation.expired": () => "Expirou sem resposta",
  "elicitation.closed": () =>
    "Este pedido não está mais aberto: a chamada terminou ou expirou, e nada foi feito. Peça de novo na thread.",
  "elicitation.alreadyAnswered": () => "Este pedido já foi respondido.",
  "elicitation.abandoned": () => "A chamada deste pedido terminou; nada foi executado",
  "elicitation.notApprover": (params) =>
    `Só ${text(params, "approvers")} pode responder este pedido.`,
  "elicitation.requiredFields": (params) =>
    `Este pedido precisa de ${text(params, "fields")}, e um botão não preenche isso. Foi recusado.`,

  "contract.stateLine": (params) =>
    `Estado: ${String(params["state"] ?? "")}. Pull requests: ${String(params["links"] ?? "")}. Evidência: ${String(params["evidence"] ?? "")}.`,
  "contract.missingFields": (params) =>
    `A reply final está sem ${String(params["fields"] ?? "")}. Inclua e chame final_reply de novo.`,
  "contract.invalidState": (params) =>
    `O estado precisa ser um de ${String(params["states"] ?? "")}. Reescreva a reply final.`,
  "reply.guard": () =>
    "Uma mensagem mais nova na thread casou com a condição configurada. A reply não foi enviada e a execução terminou.",
  "trigger.pattern.label": () => "Padrões",
  "trigger.pattern.locked": () => "Esse padrão fica no YAML. O formulário não altera.",
  "trigger.pattern.modeAll": () => "Todas as linhas",
  "trigger.pattern.modeAny": () => "Qualquer linha",
  "trigger.pattern.descriptionAll": () =>
    "Um item por linha. Uma linha é texto literal. Comece a linha com regex: para uma expressão regular. Todas as linhas precisam casar. Vazio casa com qualquer mensagem.",
  "trigger.pattern.descriptionAny": () =>
    "Um termo por linha. A mensagem casa quando contém qualquer termo.",
  "trigger.locale.label": () => "Idioma",
  "trigger.locale.description": () =>
    "Idioma das mensagens de sistema que esta automação envia. O padrão é inglês.",
  "trigger.locale.default": () => "Padrão",
  "trigger.locale.en": () => "Inglês",
  "trigger.locale.pt": () => "Português (Brasil)",
  "trigger.outputs.title": () => "Saídas",
  "trigger.outputs.description": () =>
    "O que esta execução pode publicar. Deixe o máximo vazio para não ter limite.",
  "trigger.outputs.type": () => "Saída",
  "trigger.outputs.max": () => "Máximo",
  "trigger.outputs.required": () => "Obrigatória",
  "trigger.outputs.requiredDescription": () => "A execução falha se esta saída faltar.",
  "trigger.outputs.add": () => "Adicionar saída",
  "trigger.outputs.remove": () => "Remover saída",
  "trigger.groups.label": () => "Grupos",
  "trigger.groups.description": () =>
    "Ids de conversa separados por vírgula. Vazio inclui todos os grupos.",
  "trigger.audience.label": () => "Público",
  "trigger.audience.description": () =>
    "Todo mundo que a conexão enxerga, ou uma lista de pessoas.",
  "trigger.audience.everyone": () => "Todo mundo",
  "trigger.audience.specific": () => "Pessoas específicas",
  "trigger.audience.users": () => "IDs de usuário",
  "trigger.audience.usersDescription": () => "IDs do provedor, separados por vírgula.",
  "trigger.audience.empty": () =>
    "Informe pelo menos um ID de usuário, ou deixe que todo mundo dispare.",
  "trigger.connection.optional": () => "Deixe vazio para usar o bot da organização.",
  "trigger.connection.organizationBot": () => "Bot da organização",
  "agent.question.unattended": () =>
    "Ninguém está olhando o chat deste agente, então a ferramenta de pergunta interativa não está disponível. Se precisar de uma decisão ou de um esclarecimento, envie com a ferramenta de resposta do Hub na conversa que originou esta execução, termine o turno e espere.",
  "agent.question.resumes": () =>
    "Quando este gatilho continua a conversa, a próxima mensagem de lá retoma este mesmo agente.",
  "duration.seconds": (params) => counted(params, "segundo", "segundos"),
  "duration.minutes": (params) => counted(params, "minuto", "minutos"),
  "progress.shell": (params) => repeated(params, "Executando comando", "Executando comandos"),
  "progress.read": (params) => repeated(params, "Lendo arquivo", "Lendo arquivos"),
  "progress.search": (params) => repeated(params, "Procurando no código", "Procurando no código"),
  "progress.edit": (params) => repeated(params, "Editando arquivo", "Editando arquivos"),
  "progress.web": (params) => repeated(params, "Consultando a web", "Consultando a web"),
  "progress.other": (params) => repeated(params, "Trabalhando…", "Trabalhando…"),
  "progress.mcp": (params) =>
    repeated(
      params,
      `Consultando ${text(params, "server")}`,
      `Consultando ${text(params, "server")}`,
    ),
  "progress.summary": (params) =>
    `${counted(params, "ação", "ações")} · ${text(params, "duration")}`,
  "agent.deadline.warning": (params) =>
    `Tempo restante: ${text(params, "remaining")}. Entregue o que já tiver antes desta execução ser encerrada: abra um pull request em rascunho ou responda com o estado e o caminho do trabalho, e termine o turno.`,
};

export const catalogs: Readonly<Record<Locale, MessageCatalog>> = {
  en,
  "pt-BR": ptBR,
};

/** Every key in the catalog, so a test can check each locale has all of them. */
export const MESSAGE_KEYS: readonly MessageKey[] = [
  "failure.timeout",
  "failure.idle",
  "failure.machine",
  "failure.unknown",
  "failure.interrupted",
  "failure.noAnswer",
  "failure.details.show",
  "failure.details.hide",
  "failure.mcpUnreachable",
  "failure.mcpMissingTools",
  "failure.mcpUnsetEnv",
  "failure.mcpHeader",
  "failure.mcpUnsupported",
  "failure.deniedToolsUnsupported",
  "failure.deniedToolsProvider",
  "failure.githubRepositoryAccess",
  "failure.githubAccess",
  "outbound.tooLong",
  "outbound.tooManyParagraphs",
  "outbound.narration",
  "outbound.wrongLanguage",
  "outbound.fileLinkOutside",
  "outbound.invalidMention",
  "outbound.rawUserId",
  "choice.chosen",
  "elicitation.details",
  "elicitation.showDetails",
  "elicitation.hideDetails",
  "elicitation.server",
  "elicitation.tool",
  "elicitation.allow",
  "elicitation.decline",
  "elicitation.allowed",
  "elicitation.refused",
  "elicitation.expired",
  "elicitation.closed",
  "elicitation.alreadyAnswered",
  "elicitation.abandoned",
  "elicitation.notApprover",
  "elicitation.requiredFields",
  "contract.stateLine",
  "contract.missingFields",
  "contract.invalidState",
  "reply.guard",
  "trigger.pattern.label",
  "trigger.pattern.locked",
  "trigger.pattern.modeAll",
  "trigger.pattern.modeAny",
  "trigger.pattern.descriptionAll",
  "trigger.pattern.descriptionAny",
  "trigger.locale.label",
  "trigger.locale.description",
  "trigger.locale.default",
  "trigger.locale.en",
  "trigger.locale.pt",
  "trigger.outputs.title",
  "trigger.outputs.description",
  "trigger.outputs.type",
  "trigger.outputs.max",
  "trigger.outputs.required",
  "trigger.outputs.requiredDescription",
  "trigger.outputs.add",
  "trigger.outputs.remove",
  "trigger.groups.label",
  "trigger.groups.description",
  "trigger.audience.label",
  "trigger.audience.description",
  "trigger.audience.everyone",
  "trigger.audience.specific",
  "trigger.audience.users",
  "trigger.audience.usersDescription",
  "trigger.audience.empty",
  "trigger.connection.optional",
  "trigger.connection.organizationBot",
  "agent.question.unattended",
  "agent.question.resumes",
  "duration.seconds",
  "duration.minutes",
  "progress.shell",
  "progress.read",
  "progress.search",
  "progress.edit",
  "progress.web",
  "progress.other",
  "progress.mcp",
  "progress.summary",
  "agent.deadline.warning",
];

/**
 * The catalog locale for a stored value.
 *
 * Absent, unsupported, and unknown values read as `en`, so a configuration written by
 * another version never leaves a person without a sentence.
 *
 * @param value - Locale recorded on the trigger or execution
 * @returns A shipped locale
 */
export function localeOf(value: string | undefined): Locale {
  return value === "pt-BR" ? value : DEFAULT_LOCALE;
}

/**
 * A person's language tag mapped to a shipped locale. `pt` and `pt-br` are the
 * common tags Telegram sends; anything else falls back to the default.
 */
export function localeFromLanguageCode(value: string | undefined): Locale {
  const normalized = value?.toLowerCase();
  if (normalized === "pt" || normalized === "pt-br") {
    return "pt-BR";
  }
  return DEFAULT_LOCALE;
}

/**
 * One system sentence, in the requested locale and falling back to `en`.
 *
 * @param locale - Locale of the trigger, or undefined for the default
 * @param key - Catalog key
 * @param params - Values the entry interpolates
 * @returns The sentence a person reads
 */
export function message(
  locale: string | undefined,
  key: MessageKey,
  params: MessageParams = {},
): string {
  return catalogs[localeOf(locale)][key](params);
}

/**
 * How long the agent still has, in a sentence a person could read.
 *
 * Under a minute the value is seconds. From a minute up it is whole minutes.
 *
 * @param locale - Locale of the trigger, or undefined for English
 * @param ms - Milliseconds remaining, zero or more
 * @returns The formatted remainder
 */
export function formatRemaining(locale: string | undefined, ms: number): string {
  return formatDuration(locale, ms);
}

/**
 * How long a step has been running, in a phrase a person could read.
 *
 * @param locale - Locale of the trigger, or undefined for English
 * @param ms - Milliseconds elapsed, zero or more
 * @returns The formatted duration
 */
export function formatElapsed(locale: string | undefined, ms: number): string {
  return formatDuration(locale, ms);
}

/**
 * The total time of a row, as short as `12 s` or `2 min`, the same in every locale.
 *
 * @param ms - Milliseconds elapsed, zero or more
 * @returns The compact duration
 */
export function formatShortElapsed(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${String(seconds)} s`;
  return `${String(Math.max(1, Math.round(seconds / 60)))} min`;
}

/**
 * Under a minute the value is seconds. From a minute up it is whole minutes.
 *
 * @param locale - Locale of the trigger, or undefined for English
 * @param ms - Milliseconds, zero or more
 * @returns The formatted duration
 */
function formatDuration(locale: string | undefined, ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return message(locale, "duration.seconds", { count: seconds });
  return message(locale, "duration.minutes", {
    count: Math.max(1, Math.round(seconds / 60)),
  });
}

/**
 * A required interpolation value, written as text.
 *
 * A missing value is a programming error in the call site, so it throws instead of
 * leaving `undefined` in a sentence a person reads.
 */
function text(params: MessageParams, name: string): string {
  const found = params[name];
  if (found === undefined) throw new Error(`message parameter is missing: ${name}`);
  return String(found);
}

/**
 * A label that counts the repeats of the same action, such as `Running commands (3)`.
 *
 * @param params - Carries `count`, how many calls of this kind came in a row
 * @param once - Label for a single call
 * @param many - Label for two or more calls, which also gets the count
 * @returns The label
 */
function repeated(params: MessageParams, once: string, many: string): string {
  const count = Number(text(params, "count"));
  return count > 1 ? `${many} (${String(count)})` : once;
}

function counted(params: MessageParams, singular: string, plural: string): string {
  const count = Number(text(params, "count"));
  return `${String(count)} ${count === 1 ? singular : plural}`;
}

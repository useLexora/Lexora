if (( ${+LEXORA_ORIGINAL_ZDOTDIR} )); then
    export ZDOTDIR="$LEXORA_ORIGINAL_ZDOTDIR"
    unset LEXORA_ORIGINAL_ZDOTDIR
else
    unset ZDOTDIR
fi

function __lexora_zsh_init {
    precmd_functions=("${(@)precmd_functions:#__lexora_zsh_init}")
    builtin unfunction __lexora_zsh_init
    [[ -o rcs && -o promptpercent && -t 2 && -n ${PS1-} && ${(t)PS1} != *readonly* ]] || return 0
    emulate -L zsh
    local hook
    for hook in precmd preexec $precmd_functions $preexec_functions; do
        case "$PS1 $RPROMPT ${functions[$hook]}" in
            *']133;'*|*']633;'*) return 0 ;;
        esac
    done
    function __lexora_zsh_prompt {
        case ${PS1-} in
            ''|*']133;'*|*']633;'*) return 0 ;;
        esac
        PS1=$'%{\e]133;D\a\e]133;A\a%}'"$PS1"$'%{\e]133;B\a%}'
    }
    function __lexora_zsh_preexec {
        if [[ ${PS1-} == *$'\e]133;B\a%}' ]]; then
            builtin printf '\033]133;C\a' >&2
        fi
    }
    precmd_functions+=(__lexora_zsh_prompt)
    preexec_functions+=(__lexora_zsh_preexec)
    __lexora_zsh_prompt
}
precmd_functions+=(__lexora_zsh_init)

if [[ -r ${ZDOTDIR-$HOME}/.zshenv ]]; then
    builtin source "${ZDOTDIR-$HOME}/.zshenv"
fi

if [[ -r ~/.bashrc ]]; then
    builtin source ~/.bashrc
fi

(( BASH_VERSINFO[0] > 4 || BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4 )) || return 0
[[ $- == *i* && $- != *a* && -t 0 && -t 2 && -n ${PS1-} && -z ${PS1@a} ]] || return 0
builtin declare -p PS0 &>/dev/null && return 0
case "$PS1 ${PROMPT_COMMAND[*]}" in
    *']133;'*|*']633;'*) return 0 ;;
esac

PS0='\e]133;C\a'
PS1='\[\e]133;D\a\e]133;A\a\]'"$PS1"'\[\e]133;B\a\]'
